// [native-autonomy] Maintained directly in /mnt/data/qq-agent/app git repo.
// 近期表达反馈（expression drift v3：含角色设定锚点词防符号化依赖）——纯确定性统计，不调模型、不改正文、不判决对错。
//
// 目的：
// 1. 句式/起手式漂移：让她注意到"最近某种 4 字表达、起手词或连续反问可能重复得有点多"；
// 2. 设定符号锚点防依赖（2026-11-18 新增）：当对方并未主动谈及外貌/种族/糖果时，若她在近期回应里已经主动拿
//    「头上的角」「嗷呜/咬人」「讨糖交易」「记小本本」「叫龙血统」说事，立即注入轻量刹车提醒，打破历史回音室惯性。

const MAX_UNITS = 8;
const MAX_AGE_MS = 12 * 3600_000;
const UNIT_GAP_MS = 8000;
const PHRASE_LEN = 4;
const PHRASE_MIN_UNITS = 3;
const OPENER_MIN_UNITS = 3;
const MAX_TEXT = 460;

const FUNCTION_CHARS = new Set(Array.from('你我他她它的了吗呢吧啊呀嘛哈嘿哦嗯那这就都还是在与和跟给把被不很太又再也才想说做去来好行一二三四五六七八九十'));
const ADDRESS_WORDS = ['达令', '宝贝', '亲爱的', '老哥', '老姐', '兄弟', '姐妹', '大佬', '同学', '老师', '哥哥', '姐姐', '弟弟', '妹妹', '群友'];
const CLARIFY_WORDS = ['什么', '怎么', '哪', '为什么', '谁', '多少', '几', '是不是要', '要不要'];

// 排除所有含“角”但非解剖学头角的日常词汇与界面方位词
const NON_HORN_WORDS = /左上角|右上角|左下角|右下角|拐弯抹角|角色|角度|三角|角落|嘴角|眼角|主角|配角|视角|直角|锐角|钝角|外角|内角|对角|号角|一角|转角|街角|死角|墙角|衣角|裙角|桌角|书角|豆角|八角|牛角包|羊角包|角标|角逐|口角|选角|广角|暗角|棱角|稜角|四角/g;

function stripMetaSegments(text) {
  return String(text ?? '')
    .replace(/\[引用[^\]]*\]/g, ' ')
    .replace(/\[[^\]]{0,80}\]/g, ' ');
}

export function hasAnatomicalHorn(text) {
  const s = stripMetaSegments(text);
  if (!s.includes('角')) return false;
  return s.replace(NON_HORN_WORDS, '').includes('角');
}

function cleanForStat(text) {
  return stripMetaSegments(text)
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/@\S+/g, ' ')
    .replace(/「[^」]{0,60}」/g, ' ')
    .replace(/[\s\p{P}\p{S}\dA-Za-z]/gu, '');
}

function hasContent(chars) {
  return chars.filter((c) => !FUNCTION_CHARS.has(c)).length >= 2;
}

function isAddressOnly(gram) {
  return ADDRESS_WORDS.some((w) => gram.includes(w));
}

/**
 * 把最近的对话聚合成"回应单元"。
 * 传入 rows 应是同一会话按时间排序的消息（含 self 与别人）；别人的发言用来切分轮次并记录触发语境。
 */
export function collectUnits(rows = [], { now = Date.now() } = {}) {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && Number(r.ts) > 0 && now - Number(r.ts) <= MAX_AGE_MS)
    .sort((a, b) => Number(a.ts) - Number(b.ts));
  const units = [];
  let cur = null;
  let boundary = true;
  let pendingUser = [];
  for (const row of list) {
    const ts = Number(row.ts);
    const text = String(row.text ?? '').trim();
    const lease = String(row.leaseId ?? row.lease_id ?? row.runId ?? '').trim();
    if (!row.self) {
      cur = null;
      boundary = true;
      if (text) pendingUser.push(text);
      continue;
    }
    if (!text) continue;
    if (cur && lease && cur.lease && lease === cur.lease) {
      cur.parts.push(text);
      cur.lastTs = ts;
      continue;
    }
    if (cur && !lease && !cur.lease && !boundary) {
      cur.parts.push(text);
      cur.lastTs = ts;
      cur.approx = true;
      continue;
    }
    if (cur && !lease && !cur.lease && ts - cur.lastTs <= UNIT_GAP_MS) {
      cur.parts.push(text);
      cur.lastTs = ts;
      cur.approx = true;
      continue;
    }
    cur = {
      parts: [text],
      userContext: pendingUser.join('\n'),
      firstTs: ts,
      lastTs: ts,
      lease,
      approx: !lease
    };
    pendingUser = [];
    units.push(cur);
    boundary = false;
  }
  return units.slice(-MAX_UNITS);
}

/** 求确认式反问：以呢/吧/吗 结尾且不含澄清疑问词；含疑问词的算真正的澄清问题，不统计。 */
function isConfirmSeekingAsk(text) {
  const s = String(text || '').trim();
  if (!/[？?]\s*$/.test(s)) return false;
  if (CLARIFY_WORDS.some((w) => s.includes(w))) return false;
  return /[呢吧吗]\s*[？?]\s*$/.test(s);
}

function detectAnchorCrutches(units = []) {
  let hornUnprompted = 0;
  let biteUnprompted = 0;
  let candyUnprompted = 0;
  let notebookUnprompted = 0;
  let bookDrawUnprompted = 0;
  let puOpener = 0;
  let surpriseOpener = 0;
  let shibaEnding = 0;
  let checkInNag = 0;
  let darlingTail = 0;
  let commentatorCount = 0;
  for (const u of units) {
    const parts = (u.parts || []).map((p) => stripMetaSegments(p).trim()).filter(Boolean);
    const botText = parts.join('\n');
    const usrText = stripMetaSegments(u.userContext || '');
    if (hasAnatomicalHorn(botText) && !hasAnatomicalHorn(usrText)) hornUnprompted += 1;
    if (/咬你|乱咬|嗷呜|啃你/.test(botText) && !/咬|嗷呜/.test(usrText)) biteUnprompted += 1;
    if (/棒棒糖|颗糖|分糖|拿甜的|草莓大福/.test(botText) && !/糖|甜|大福/.test(usrText)) candyUnprompted += 1;
    if (/小本本/.test(botText) && !/小本本/.test(usrText)) notebookUnprompted += 1;
    if (/绘本|画本|涂涂画画|画绘本|涂鸦/.test(botText)
      && !/绘本|画本|画|涂|书|在干嘛|干嘛呢|在做啥|做什么|在干啥|忙什么/.test(usrText)) {
      bookDrawUnprompted += 1;
    }
    if (parts.some((p) => /^噗(?:[，, ~～!！]|$)/.test(p))) puOpener += 1;
    if (parts.some((p) => /^(?:诶|哇)(?:[，,？?！! ~～]|$)/.test(p))) surpriseOpener += 1;
    if (parts.some((p) => /(?:是吧|可还行)[？?~～!！]*$/.test(p))) shibaEnding += 1;
    if (
      /吃晚饭没|吃了没|吃过.*没|累不累|明天.*早起|别熬太晚|早点休息|搞不定.*再叫我|钻被窝|钻进被窝|好好补觉|快去睡/.test(botText)
      && !/吃饭|晚饭|午饭|早饭|吃了|饿了|熬夜|几点睡|早起|累死|下班|睡觉|补觉|好困/.test(usrText)
    ) {
      checkInNag += 1;
    }
    if (parts.some((p) => p.length > 9 && /Darling[？?~～!！]*$/i.test(p))) darlingTail += 1;
  }

  const recent6 = units.slice(-6);
  for (const u of recent6) {
    const firstPart = (u.parts || []).map((p) => stripMetaSegments(p).trim()).filter(Boolean)[0] || '';
    if (/^(?:刚发完.{1,12}又|一上来就|周[一二三四五六日天]一上来|一口气(?:连甩|捞出|发了|甩了)|这就(?:提前|进入|开始|红温)|这是(?:刚|把|跳完|准备|要拿)|你还真把.+发出来|合着(?:你们|这是|放学|还是|周末))/u.test(firstPart)) {
      commentatorCount += 1;
    }
  }
  const recent5 = units.slice(-5);
  const twoBubbleStreak = recent5.length === 5
    && recent5.every((u) => (u.parts || []).map((p) => stripMetaSegments(p).trim()).filter(Boolean).length === 2);

  const tail4Parts = units
    .slice(-4)
    .flatMap((u) => (u.parts || []).map((p) => stripMetaSegments(p).trim()).filter(Boolean));
  let streakChar = '';
  let streakCount = 0;
  let repeatedParticle = '';
  let repeatedStreak = 0;
  for (const p of tail4Parts) {
    const m = /([呀啦嘛哦呢啊哈咯呐])[？?~～!！]*$/.exec(p);
    const ch = m ? m[1] : '';
    if (ch && ch === streakChar) {
      streakCount += 1;
    } else if (ch) {
      streakChar = ch;
      streakCount = 1;
    } else {
      streakChar = '';
      streakCount = 0;
    }
    if (streakCount >= 5 && streakCount > repeatedStreak) {
      repeatedParticle = ch;
      repeatedStreak = streakCount;
    }
  }

  const tail6Parts = units
    .slice(-6)
    .flatMap((u) => (u.parts || [])
      .map((p) => stripMetaSegments(p).replace(/https?:\/\/\S+/g, ' ').trim())
      .filter(Boolean));
  const tildeCount = tail6Parts.filter((p) => /[～~]/.test(p)).length;
  const softTailCount = tail4Parts.filter((p) => /[呀啦嘛呢哦][？?~～!！]*$/.test(p)).length;

  // Short interjections disappear in a three-character prefix count. Count
  // openings once per exchange, not once for each bubble. Never echo the words.
  const hesitant = units.slice(-3).filter(u => {
    const first = (u.parts || []).map(p => stripMetaSegments(p).trim()).find(Boolean) || '';
    return /^(?:[哎唉诶]呀|哎哟|哎呦|啊这|(?:唔+|嗯嗯)(?=[，,。.!！?？…~～\s]|我|这|那|你|好像|记|还|一时|$))/u.test(first);
  });
  const out = [];
  // Multiple bubbles or a quoted compliment aren't separate reactions.
  const cheer = units.slice(-3).filter(u => (u.parts || []).some(part => {
    const own = stripMetaSegments(part).replace(/「[^」]*」|『[^』]*』|《[^》]*》|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'/gu, ' ');
    return /(?:^|[，,。!！\s])(?:那)?(?:确实|没错|说得对|太对了|就是嘛)(?:[，,。!！\s]|$)|(?:也太|真的?很|特别|好|太|确实很)(?:可爱|好看|漂亮|厉害|治愈|温柔|有创意|有意思|棒|绝了|强了|帅了)/u.test(own);
  }));
  if (cheer.length >= 2) {
    out.push('最近几轮常先赞同或夸奖。平常聊天说自己的反应就好，不必每次都捧场或接着问。报喜、求鼓励或需要安慰时照常关心');
  }
  if (hesitant.length >= 2) {
    out.push('最近几次都先感叹或迟疑，这回略过刚用过的起句，直接接眼前的事，语气仍可以很亲近');
  }
  if (hornUnprompted >= 1) {
    out.push(`已主动拿「头上的角」说事 ${hornUnprompted} 次（除非对方此刻正问起外貌，否则请勿再提角或拿角打比方）`);
  }
  if (biteUnprompted >= 2) {
    out.push(`已主动用「嗷呜/咬人」套路 ${biteUnprompted} 次`);
  }
  if (candyUnprompted >= 2) {
    out.push(`已主动拿「讨糖/甜食交易」说事 ${candyUnprompted} 次`);
  }
  if (notebookUnprompted >= 1) {
    out.push('已主动提过「记小本本」');
  }
  if (bookDrawUnprompted >= 1) {
    out.push(`已主动拿「翻绘本/涂涂画画」垫话 ${bookDrawUnprompted} 次（对方未问你在干嘛也未聊画画时，请直接围绕当前话题交流，不要再播报翻绘本或涂画动作，也不要把看故事书与涂画混为一谈）`);
  }
  if (tildeCount >= 1) {
    out.push(`最近回复带了波浪号「～」（${tildeCount} 次），容易显得娇柔做作；请彻底去掉波浪号，用干脆利落的少女口吻直接收尾`);
  }
  if (puOpener >= 2) {
    out.push(`最近 ${puOpener} 次用「噗」起手（可改用更平缓自然的温和接话）`);
  }
  if (surpriseOpener >= 3) {
    out.push(`最近 ${surpriseOpener} 次用「诶/哇」惊叹起手，换个更直率自然的切入角度直接接话`);
  }
  if (shibaEnding >= 2) {
    out.push(`最近 ${shibaEnding} 次用「…是吧 / 可还行」定性吐槽收尾（建议回到平视温和交流）`);
  }
  if (checkInNag >= 3) {
    out.push(`已连续 ${checkInNag} 轮关心吃饭或作息（点到即止即可翻篇，勿再追问或学姐式叮嘱）`);
  }
  if (repeatedParticle && repeatedStreak >= 5) {
    out.push(`最近连着 ${repeatedStreak} 条都以同一个「${repeatedParticle}」收尾，可换着搭配呀/啦/嘛/呢/哦/呐或偶有短收，会更灵动`);
  } else if (tail4Parts.length >= 6 && softTailCount / tail4Parts.length >= 0.75) {
    out.push(`最近几乎每条气泡都挂了「呀/啦/嘛/呢」软尾音（${softTailCount}/${tail4Parts.length}），多几句干脆利落的无尾词短句，保持飒爽明快的呼吸感`);
  }
  if (darlingTail >= 1) {
    out.push('出现句尾挂「Darling」尾缀，需要唤他时请仅放句首或单独轻唤');
  }
  if (twoBubbleStreak) {
    out.push('最近连续 5 轮都机械固定拆成 2 条气泡，像预设脚本；一句话能说完时直接发 1 条即可，不必硬凑第二条');
  }
  if (commentatorCount >= 2) {
    out.push(`最近 ${commentatorCount} 次像场外解说员一样先复盘总结对方的发言动作（如「刚发完…又… / 一上来就… / 这是…了吧」），请直接站在局内给第一反应，别复述对方刚做了什么`);
  }
  const oilyClicheCount = tail6Parts.filter((p) =>
    /(?:仪式感.*拉满|直接拉满|原地躺平|省电模式|纯纯是|无缝换班|免死金牌|物理解决|物理意义上|看把你(?:给)?(?:美|能)得|挺像那么回事|有模有样|有板有眼|门儿清|顺杆爬|^(?:客气啥|好嘞)(?:[，,！!~～]|$))/u.test(p)
  ).length;
  if (oilyClicheCount >= 2) {
    out.push(`最近冒出较多油滑套话或老油条口癖（${oilyClicheCount} 次，如「合着/拉满/看把你美得/像那么回事/客气啥」），请收起社会老油条腔，回到 02 清透鲜活、略带神秘与小傲气的少女口吻`);
  }
  const queshiCount = tail6Parts.filter((p) => /(?:^|[，,\s])(?:那)?确实(?:[，,！!？?啦呀呢啊吧咯]|$)/u.test(p)).length;
  if (queshiCount >= 2) {
    out.push(`最近 ${queshiCount} 次用「确实」起手附和，可直接顺着具体画面或细节表态，少用万能附和词`);
  }
  const tingDeCount = tail6Parts.filter((p) => /挺[\u4e00-\u9fa5]{1,3}的(?:[，,！!？?啦呀呢吧啊咯]|$)/u.test(p)).length;
  if (tingDeCount >= 3) {
    out.push(`最近 ${tingDeCount} 次套用「挺…的」句式，可改用更鲜活具体的感官或直觉表达`);
  }
  const praiseEchoCount = tail6Parts.filter((p) => /(?:够帅的|挺帅|挺带劲|挺带感)/u.test(p)).length;
  if (praiseEchoCount >= 3) {
    out.push(`最近连续 ${praiseEchoCount} 次用「挺帅/够帅的/挺带劲」顺毛捧场，有自己的看法就直接说，没必要再凑一句`);
  }
  const goodEyeCount = tail6Parts.filter((p) => /算你(?:有眼光|识货|厉害)/u.test(p)).length;
  if (goodEyeCount >= 2) {
    out.push(`最近已回过 ${goodEyeCount} 次「算你有眼光/识货」，被夸时大方收下就好`);
  }
  const pushbackClicheCount = tail6Parts.filter((p) =>
    /(?:少(?:来|在这|拿|得意|哄|装|贫|套|肉麻|扯)|想得(?:倒)?(?:挺)?美|偏不.{0,6}[，,].*(?:拿我怎么样|管不着)|自己.{1,8}去(?:[，,]|$))/u.test(p)
  ).length;
  if (pushbackClicheCount >= 2) {
    out.push(`最近 ${pushbackClicheCount} 次用了「少来…/想得美/偏不…/自己…去」式架盾推挡腔，接玩笑时可换成顺着对方的话反话正说、歪解字面或懒洋洋装傻滑过去`);
  }
  const commaTwoHalfCount = tail6Parts.filter((p) =>
    p.length <= 36 && /^[^，,\n]{2,18}[，,][^，,\n]{2,22}$/u.test(p)
  ).length;
  if (tail6Parts.length >= 5 && commaTwoHalfCount >= 5) {
    out.push(`最近连着 ${commaTwoHalfCount} 句都写成「前半句，后半句」的逗号两半句节奏，接下来闲聊不妨试试不打逗号、只用一个短词或半句短碎片干脆收住`);
  }
  return out;
}

/** 统计并生成一句很短、语气为"可能"的反馈；没有明显重复时返回空字符串。 */
export function buildExpressionFeedback(units = []) {
  const anchorFacts = detectAnchorCrutches(units);
  const cleaned = (units || [])
    .map((u) => (u.parts || []).map(cleanForStat).join(''))
    .filter((t) => t.length >= 2);

  let phrases = [];
  let openerLine = '';
  let askLine = '';
  if (cleaned.length >= PHRASE_MIN_UNITS) {
    const counts = new Map();
    cleaned.forEach((text) => {
      const seen = new Set();
      for (let i = 0; i + PHRASE_LEN <= text.length; i += 1) {
        const gram = text.slice(i, i + PHRASE_LEN);
        if (seen.has(gram)) continue;
        if (!hasContent(Array.from(gram))) continue;
        if (isAddressOnly(gram)) continue;
        seen.add(gram);
        counts.set(gram, (counts.get(gram) || 0) + 1);
      }
    });
    phrases = [...counts.entries()]
      .filter(([, n]) => n >= PHRASE_MIN_UNITS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([p, n]) => `「${p}」在 ${n} 次回应里出现`);

    const openers = new Map();
    cleaned.forEach((text) => {
      const head = text.slice(0, 3);
      if (head.length < 2 || !hasContent(Array.from(head)) || isAddressOnly(head)) return;
      openers.set(head, (openers.get(head) || 0) + 1);
    });
    const opener = [...openers.entries()]
      .filter(([, n]) => n >= OPENER_MIN_UNITS)
      .sort((a, b) => b[1] - a[1])[0];
    openerLine = opener ? `${opener[1]} 次回应都以「${opener[0]}」开头` : '';

    const tail = units.slice(-3);
    const asks = tail.length === 3
      && tail.every((u) => (u.parts || []).some((p) => isConfirmSeekingAsk(String(p))));
    askLine = asks ? '最近 3 次回应都在用求确认的反问收尾' : '';
  }

  const facts = [...anchorFacts, ...phrases, openerLine, askLine].filter(Boolean);
  if (!facts.length) return '';

  const approx = units.some((u) => u.approx);
  let text = `【近期表达反馈（内部参考，不必解释，也不必照抄替换）】\n`
    + `- 最近 ${Math.max(cleaned.length, units.length)} 次回应里，${facts.join('；')}。\n`
    + `- 如果对方正在延续这个话题或明确问及，自然回应即可；否则本轮请直接顺着对方当前意思换个生活化角度聊，不重复依赖固定设定道具。`
    + (approx ? '\n- （轮次按对话边界近似划分）' : '');
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}…`;
  return text;
}
