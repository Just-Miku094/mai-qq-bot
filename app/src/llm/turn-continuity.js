// 只看本轮已经获准放进提示词的本会话片段，不存情绪档案，不跨会话取数，不触发发送或排期。
const minute = 60000;
const stop = /别再问|不用问|别问|不要问|别再追问|不想聊|不想说|别提|别打扰|先不聊|先别说|先忙|要睡了|晚安/;
const reset = /没事了|好多了|已经好了|不难过了|不委屈了|不紧张了|解决了|换个话题|说点别的|算了/;
const invite = /^(?:我)?(?:晚点|过一会儿|过会儿|一会儿)(?:你)?(?:可以|记得|再)?(?:来)?问问我(?:怎么样了|结果|考得怎么样|面试怎么样|进展)?[吧哦呀啊。！!~～]*$/u;

// 只认直接请求。排除转述、引用、否定和改口，避免把“别回拍”“不用回家”当成暂停。
function boundary(row) {
  if (row.reply || row.text.length > 100 || /[“”「」『』"：:]/u.test(row.text)) return '';
  const text = row.mentionsSelf ? row.text.trim().replace(/^@[^\s，,]{1,32}[\s，,]+/u, '') : row.text.trim();
  if (/但是|还是|改成|不过|可以回|现在回|其实|算了/.test(text)) return '';
  if (/^(?:等我(?:打完字|说完|发完|贴完)[，, ]+)?(?:请|你)?(?:先|暂时)?(?:别|不要|不用|无需)(?:回(?:复)?(?:我|消息)?|出声|发消息)[了吧哦呀啊啦哈呗噢。！!~～]*(?:[，, ]+我(?:还没|想|正在|先|再)[^，,。！？!?]{1,18})?[。！!~～]*$/u.test(text)) return 'wait';
  if (/(?:^|[，,。！! ])(?:请|你)?(?:先)?(?:别|不要|不用)(?:再)?(?:追问|问我(?:原因)?|问为什么)[了吧哦呀啊。！!~～]*(?:[，, ]*好吗[？?]?)?$/u.test(text)) return 'listen';
  if (/(?:^|[，,。！! ])(?:请|你)?(?:先)?(?:别|不要|不用)(?:再)?给(?:我)?建议[了吧哦呀啊。！!~～]*$/u.test(text)) return 'support';
  return '';
}

function tone(text) {
  const match = /^我(?:现在|今天|这会儿)?(?:有点|有些|好|很|特别|真的|挺|超级)?(难过|委屈|失落|紧张|焦虑|开心|高兴|期待|兴奋)(?:了|的)?[啊呀哎呢哦。！!~～…]*$/u.exec(text);
  if (!match) return '';
  if (/开心|高兴|兴奋/.test(match[1])) return '开心';
  if (match[1] === '期待') return '期待';
  if (/紧张|焦虑/.test(match[1])) return '紧张';
  return '低落';
}

// 只识别完整的两人对话片段。有人点名、转述后另问意见时，交给正常对话逻辑。
function isSideDialogue(text) {
  if (text.length > 240 || /@|你怎么看|你觉得|帮我|请问|大家|怎么看待|分析|翻译|总结|解释/.test(text)) return false;
  const match = /^([\p{Script=Han}A-Za-z]{1,6})[：:]\s*([^：:\n]{1,90}?)[？?!！。；;\n]\s*([\p{Script=Han}A-Za-z]{1,6})[：:]\s*([^：:\n？?！!。；;]{1,70})[。！!]?$/u.exec(text.trim());
  if (!match || match[1] === match[3] || /^(我|你|系统|问题|回答|答案|时间|地址|标题|内容|备注)$/u.test(match[1])) return false;
  return match[2].startsWith(match[3]) || (match[1] === '甲' && match[3] === '乙');
}

// 仅跳过明确要求暂停的当前批次，不持久化静音状态。
export function requestedPause({ kind, chatId, selfId, triggerEntries = [] }) {
  const last = triggerEntries.at(-1);
  if (!last || last.self || last.eventKind !== 'message' || typeof last.text !== 'string'
      || last.chatKey !== kind + ':' + chatId || last.media?.length) return false;
  if (kind === 'private') {
    return String(last.senderId) === String(chatId) && !last.text.includes('@') && boundary(last) === 'wait';
  }
  if (kind !== 'group' || triggerEntries.length !== 1 || !selfId) return false;
  const reply = String(last.reply?.senderId || '');
  if (last.reply && reply !== String(selfId) && reply !== 'self') return false;
  if (!last.reply && !last.mentionsSelf) return false;
  if (last.text.includes('@') && (!last.mentionsSelf || last.text.split('@').length > 2)) return false;
  return boundary({ ...last, reply: null }) === 'wait';
}

function topicCue(row, history) {
  const text = row.text.trim().replace(/^@[^\s，,]{1,32}[\s，,]+/u, '');
  if (text.length > 180 || /[”「」『』]/u.test(text)) return '';
  if (/(?:帮我|能|可以|麻烦|请|你).{0,5}(?:解释|讲解|说明)|什么意思|怎么理解/.test(text)) {
    return '先找到对方要解释的原句或概念，直接讲清它。只有“没看懂”却缺原题时，简短问具体是哪段或请贴原文，别跟着说自己也没看懂。';
  }
  if (!/^(?:那|所以|等下|对了|你说)?(?:刚才|之前|最后|到底|还是|那个|这个|它|他|她|我|咱们|我们|再说|还记得|说好)/u.test(text)
      || !/[？?]|哪个|哪[天里个]|几点|多少|谁|怎么|吗|呢/.test(text)) return '';
  const same = history.filter((m) => !m.self && String(m.senderId) === String(row.senderId));
  if (!same.length && !/那个|这个/.test(text)) return '';
  const corrected = same.some((m) => /改成|改到|说错|记错|更正|取消|不是.{1,30}是/.test(m.text));
  return (corrected ? '对方之前有改口，按同一人对这件事最后确认的版本回答。' : '按引用和当前说话人核对前文。')
    + '只接当前问题，不把别人的安排或自己的猜测当成对方说过的话。指代明确就直接答；有多个可能就只问缺的那一点。';
}


function interactionCue(row, recent) {
  const text = row.text.trim().replace(/^@[^\s，,]{1,32}[\s，,]+/u, '');
  if (text.length > 180 || /[“”「」『』"]/.test(text)) return '';
  if (/^(?:好友说[：:]\s*)?(?:请|麻烦你)?(?:拍回来|回拍|戳回来|回戳)(?:一下|我一下|我)?[呀吧啦啊哦嘛。！!~～]*$/u.test(text)) {
    return '对方只想让你回拍。只拟一次 send_poke，文字留空。成功回执本身就是回应，失败或未确认都别说拍过了，也别重复拍。';
  }
  if (/(?:拍了拍|戳了戳).{0,8}(?:在吗|在不在|忙吗)[？?！!。]*$/u.test(text)) {
    return '对方拍你是为了问你在不在。直接用文字回应问题，不必再回拍。';
  }
  if (!/(?:网页|页面|视频|链接|B\s*站|截[图屏]|抽帧)/iu.test(text)
      || !/(?:帮我看|看[看一下这]|先看|只看|截图发|截一张|发.{0,5}帧|抽[一帧]|描述一下|打开)/u.test(text)
      || /不用看|不要看|别看|怎么截|如何截|教程|不用截/.test(text)) return '';
  const hasAddress = (m) => /https?:\/\/|www\.|b23\.tv\/|BV[a-zA-Z0-9]{10}/i.test(m.text + '\n' + (m.reply?.text || ''));
  const hasAttachment = (m) => m.media?.length || m.reply?.media?.length;
  if (hasAttachment(row)) return '';
  const nearby = recent.filter((m) => !m.self && m.senderId === row.senderId && row.ts >= m.ts && row.ts - m.ts <= 5 * minute);
  const ownLinks = nearby.filter(hasAddress);
  if (!hasAddress(row) && ownLinks.length > 1) {
    return '对方最近贴过多条地址。先看是否明确指定了其中一条；没指定就只问想看哪一条，暂不抓拍，不擅自选最后一条。';
  }
  if (hasAddress(row) || ownLinks.length) {
    return '先核对对方要看的具体地址，多条不明确就先问清。只对已提供的公开地址尝试抓拍，等实际返回画面后再描述。抓拍成功不代表已发图，遵守对方的转发要求，未确认前不报成功。';
  }
  if (nearby.some(hasAttachment)) return '';
  if (recent.some(hasAddress)) return '前文有其他人或较早贴的地址，不能确定是这次要看的内容。请对方补发或明确引用目标链接，暂不调用工具。';
  return '对方想让你查看媒体，但当前可见消息没带可用地址。简短请对方补发对应链接或 BV 号。用一句明确的请求告诉对方发什么，只说没看到还不够。先不调用截图或发送工具，不编造画面或进度，也不要说自己没有这个能力。';
}


function groupCue(batch, selfId, labelsFor, recent) {
  if (!selfId || !batch.length) return '';
  const addressed = [];
  const others = [];
  for (const row of batch) {
    const reply = String(row.reply?.senderId || '');
    const labels = labelsFor(row);
    // 名字子串也可能出现在年份或第三人称转述里，不能覆盖引用或点名。
    const replyMe = reply === selfId || reply === 'self';
    const replyOther = reply && !replyMe && reply !== String(row.senderId);
    const atMe = row.mentionsSelf || labels.includes('@我');
    const atOther = labels.includes('艾特别人');
    if ((replyOther && atMe) || (replyMe && atOther)) {
      return '引用和点名指向不同的人。只接明确问你的部分，不代替其他群友回答。';
    }
    if (batch.length === 1 && !reply && !atMe && !atOther && !labels.some((s) => s.startsWith('提到我')) && isSideDialogue(row.text)) {
      return '这是两位群友之间的对话，没人请你参与。本轮保持安静，不补第三个人的台词，不提问，不做互动。';
    }
    const mine = atMe || replyMe;
    const other = !mine && (replyOther || atOther);
    const tag = Number.isSafeInteger(row.id) && row.id > 0 ? '#' + row.id : '';
    if (mine) addressed.push(tag);
    else if (other) others.push(tag);
  }
  if (batch.length === 1 && addressed.length) {
    const cue = interactionCue(batch[0], recent) || topicCue(batch[0], recent);
    if (cue) return cue;
  }
  if (batch.length === 1 && addressed.length && batch[0].text.length <= 100) {
    // 这里只处理明确给自己的当前正文，引用内容不参与意图判断。
    const row = batch[0];
    const direct = { ...row, reply: null, mentionsSelf: true };
    if (boundary(direct) === 'wait') {
      return '对方点名请你等一下，本轮保持安静，不发送消息或互动。';
    }
    const text = row.text.trim().replace(/^@[^\s，,]{1,32}[\s，,]+/u, '');
    const ambiguous = /[?？“”「」：:不没]|才怪|但是|可是|他说|她说|帮我|请你|怎么|哪里|讨厌|敷衍|阴阳|反话/u;
    const gratitude = /^(?:真的|真是|今天|这次)?(?:谢谢你|多亏你|幸好有你|有你真好|(?:和你|一起).{0,8}开心)/u;
    const compliment = /^(?:哇[，, ]*|我觉得)?你(?:的(?:声音|嗓音|语音|歌声|回答|解释))?(?:也|真的|真|特别|太|好|很|超|这么){0,3}(?:好听|可爱|聪明|厉害|好看|温柔|贴心|棒|靠谱|好强)(?:了|呀|啊|呢|啦|哇|哦|诶|吧|[！!。~～\s])*$/u;
    if (text.length <= 60 && !ambiguous.test(text) && (gratitude.test(text) || compliment.test(text))) {
      const focus = /聪明/.test(text) && compliment.test(text) ? '对方在夸你聪明。'
        : /声音|嗓音|语音|歌声/.test(text) && compliment.test(text) ? '对方喜欢你的声音。' : '这句像是在向你表达好感或谢意。';
      return focus + '只用一句短话回应这个具体的夸奖或谢意。从对方夸的那一点接话，开头别重复上句。不套用“得意、飘了、害羞”，不必每次都汇报心情。只说当下，不补故事、回忆或安排。';
    }
  }
  if (!others.length) return '';
  if (!addressed.length) return others.length === batch.length
    ? '这批消息在回复其他群友，问题没有问你。不要替别人答话、报位置或答应办事。没有另外点名你就保持沉默，不发送任何消息或互动。' : '';
  const direct = addressed.filter(Boolean).slice(-4).join('、');
  const side = others.filter(Boolean).slice(-4).join('、');
  return direct && side
    ? '优先看点名或回复你的 ' + direct + '。' + side + ' 另有对话对象，不要把两边的问题混在一起。'
    : '这一批有不同对话对象，分清谁在回应你，不要把别人的问题一起接过来。';
}

function careCue(rows, now, ctx) {
  const last = rows.at(-1);
  if (!last || ctx.lastMessageAt > last.ts || ctx.selfLastMessageAt > last.ts || ctx.moreUnreadDuringRun) return '';
  const ack = last.self && !last.reply && /^(?:好|好的|好呀|嗯|记住了|知道啦)[哦呀啦。！!~～]*$/u.test(last.text.trim());
  const request = ack ? rows.at(-2) : last;
  if (!request || request.self || request.reply || !invite.test(request.text.trim())) return '';
  if (ack && (last.ts < request.ts || last.ts - request.ts > 5 * minute)) return '';
  const elapsed = now - request.ts;
  if (elapsed < 30 * minute || elapsed > 6 * 60 * minute) return '';
  return '对方之前明确邀请你稍后问问。若此刻方便且尚未问过，可以简短关心一次，不猜结果，不催回复，也不要另设唤醒。';
}

export function turnContinuity(ctx, past, {
  now, personaChangedAt = 0, allowCare = false, labelsFor = () => []
}) {
  const key = String(ctx.chatKey || '');
  if (ctx.manual || ctx.paced || ctx.lifecycleContinuation) return '';
  const eligible = (m) => m.chatKey === key && m.eventKind === 'message' && typeof m.text === 'string'
    && Number.isSafeInteger(m.ts) && m.ts > 0 && m.ts <= now && m.ts >= personaChangedAt;
  const batch = (ctx.triggerEntries || []).filter((m) => eligible(m) && !m.self);
  if (ctx.kind === 'group' && /^group:\d+$/.test(key)) {
    return groupCue(batch, String(ctx.selfId || ''), labelsFor, past.filter((m) => eligible(m) && m.read));
  }
  if (ctx.kind !== 'private' || !/^private:\d+$/.test(key)) return '';
  const peer = key.slice(8);
  const partner = (m) => m.self || String(m.senderId) === peer;
  const history = past.filter((m) => eligible(m) && m.read && partner(m)).slice(-12);
  if (ctx.proactive) {
    if (ctx.triggerEntries?.length) return '';
    const latest = history.findLast((m) => !m.self);
    if (latest && !latest.reply && now - latest.ts < 6 * 60 * minute && (stop.test(latest.text) || boundary(latest) === 'wait')) {
      return '对方最近表示想安静，这次不要主动打扰。';
    }
    return allowCare ? careCue(history, now, ctx) : '';
  }
  if (!batch.length || batch.some((m) => !partner(m))) return '';
  const rows = [...history, ...batch].filter((m) => now - m.ts <= 30 * minute).sort((a, b) => a.ts - b.ts);
  const latest = batch.at(-1);
  if (rows.at(-1) === latest) {
    const intent = boundary(latest);
    if (intent === 'wait') return '对方明确要求暂停回复。本轮保持安静，不用发确认、表情、语音或其他互动，等对方重新开口。';
    if (intent === 'listen') return '对方希望你听着。可以简短接住这句话，别追问，不分析原因，不安排回访。';
    if (intent === 'support') return '对方不需要建议。顺着这件事本身回应，别列做法或用问题收尾。';
  }
  if (batch.length === 1 && rows.at(-1) === latest) {
    const cue = interactionCue(latest, history) || topicCue(latest, history);
    if (cue) return cue;
  }
  const recent = rows.slice(-6);
  if (recent.some((m) => !m.self && !m.reply && stop.test(m.text))) return '对方近期表达过不想被打扰。尊重边界，别追问或主动安排回访。';
  for (const row of recent.reverse()) {
    if (row.reply || row.text.length > 100) continue;
    if (reset.test(row.text)) return '';
    const mood = tone(row.text.trim());
    if (!mood) continue;
    const elapsed = now - row.ts;
    if (elapsed > 10 * minute) return '之前的情绪只作背景，以对方此刻的话题为准，不主动翻旧事。';
    if (row.self) return '你刚才表达过' + mood + '。话题相连时语气可以自然延续，换话题就放下，不必重复表态。';
    if (mood === '低落' || mood === '紧张') return '对方刚表达过' + mood + '。若还在聊这件事，先听对方说，不诊断、不追问，不急着给方案。';
    return '对方刚表达过' + mood + '。同一话题可以接住这份心情，别替对方补写经历或结果。';
  }
  return '';
}
