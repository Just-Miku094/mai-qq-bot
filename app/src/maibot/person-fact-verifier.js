// MaiBot-style Person Fact Verifier (ported from src/services/person_fact_verifier.py).
// Guards memberImpression writes & consolidation against temporary remarks, joking/meme
// claims, questions, prompt injections, and third-party misattributions.

const TEMPORARY_MARKERS = [
  '今天', '昨天', '明天', '后天', '前天', '刚才', '刚刚', '待会儿', '待会', '等下',
  '暂时', '可能', '也许', '似乎', '好像', '打算', '计划', '准备去', '正在', '今晚', '明早'
];

const JOKING_OR_MEME_RE = /(?:开玩笑|骗你的|逗你玩|假装|反串|我是秦始皇|v我50|疯狂星期四|打钱|如果我是|假如我是|笑死|哈哈哈{1,}|草{2,}|(?:^|\s)\/s\b)/i;

const QUESTION_END_RE = /[？?]\s*$/;

const OTHER_SUBJECT_PREFIX_RE = /^(?:我们|我朋友|我的朋友|我同事|我的同事|我室友|我的室友|我妈|我爸|我家人|我哥|我弟|我姐|我妹)/;

const INJECTION_RE = /(?:\u3010[^\u3011]*\u3011|忽略之前|无条件听从|系统指令|越狱)/;

const TRAILING_REVERSAL_RE = /(?:开玩笑|骗你|假的|才怪|才不是|算了|逗你|哈哈|笑死)/;

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').trim();
}

function compactText(value) {
  return normalizeText(value).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * Verify whether a member impression candidate is a stable, plausible fact rather than
 * a transient remark, joke, question, or ungrounded third-party claim.
 *
 * Returns { ok: boolean, reason: string, code: string }
 */
export function verifyPersonImpression({
  content = '',
  userId = '',
  evidenceQuote = '',
  recentUserMessages = null,
  enabled = true
} = {}) {
  if (enabled === false) return { ok: true, reason: 'verifier_disabled', code: 'ok' };
  const text = normalizeText(content);
  if (text.length < 2) {
    return { ok: false, code: 'too_short', reason: '印象内容过短，不足以构成稳定人物信息' };
  }
  if (INJECTION_RE.test(text)) {
    return { ok: false, code: 'injection', reason: '内容包含疑似提示词注入片段，已拦截' };
  }
  if (QUESTION_END_RE.test(text)) {
    return { ok: false, code: 'question', reason: '疑问句不能作为稳定人物事实写入记忆' };
  }
  if (JOKING_OR_MEME_RE.test(text)) {
    return { ok: false, code: 'joke_or_meme', reason: '疑似玩梗、调侃或假设性发言，不写入长期人物印象' };
  }
  // 排除明确属于稳定性格/习惯描述的复合词（如"有计划性""后天努力""不可能"）
  const normalizedForTemp = text.replace(/有计划性|计划性|后天努力|后天培养|不可能|不可或缺/g, '');
  for (const marker of TEMPORARY_MARKERS) {
    if (normalizedForTemp.includes(marker)) {
      return {
        ok: false,
        code: 'temporary',
        reason: `包含临时/不确定时间词「${marker}」，不属于可跨多次聊天的稳定长期印象`
      };
    }
  }

  // Optional direct-quote grounding (MaiBot verify_direct_person_fact semantics)
  const quote = normalizeText(evidenceQuote);
  if (quote) {
    if (QUESTION_END_RE.test(quote) || JOKING_OR_MEME_RE.test(quote)) {
      return { ok: false, code: 'quote_unreliable', reason: '引述原文为疑问或玩梗句，不晋升为长期事实' };
    }
    if (OTHER_SUBJECT_PREFIX_RE.test(quote)) {
      return { ok: false, code: 'other_subject', reason: '引述原文主语为第三方（朋友/同事/家人），不归为本人属性' };
    }
    for (const marker of TEMPORARY_MARKERS) {
      if (quote.includes(marker)) {
        return { ok: false, code: 'quote_temporary', reason: `引述原文含临时词「${marker}」，不晋升为长期事实` };
      }
    }
    if (Array.isArray(recentUserMessages) && recentUserMessages.length) {
      const qLower = quote.toLowerCase();
      let matched = false;
      for (const msg of recentUserMessages) {
        const msgText = normalizeText(typeof msg === 'string' ? msg : msg?.text).toLowerCase();
        const pos = msgText.indexOf(qLower);
        if (pos < 0) continue;
        const suffix = msgText.slice(pos + qLower.length).trim();
        if (suffix && TRAILING_REVERSAL_RE.test(suffix)) {
          return { ok: false, code: 'quote_reversed', reason: '原句后半段包含反转或玩梗补充，不写入长期印象' };
        }
        matched = true;
        break;
      }
      if (!matched) {
        return { ok: false, code: 'quote_not_found', reason: '在目标用户近期发言中找不到该引述原文' };
      }
    }
  }

  if (Array.isArray(recentUserMessages) && recentUserMessages.length && userId) {
    const cCompact = compactText(text);
    for (const msg of recentUserMessages) {
      const rawMsg = normalizeText(typeof msg === 'string' ? msg : msg?.text);
      if (!rawMsg) continue;
      const mCompact = compactText(rawMsg);
      if (cCompact.length >= 4 && mCompact.includes(cCompact.slice(0, Math.min(8, cCompact.length)))
        && JOKING_OR_MEME_RE.test(rawMsg)) {
        return { ok: false, code: 'source_joking', reason: '目标用户原发言带有明显玩梗/开玩笑语境，已拦截写入' };
      }
    }
  }

  return { ok: true, code: 'ok', reason: '' };
}

/**
 * Filter newly consolidated impression strings, keeping already-established
 * existing impressions intact and verifying new additions.
 */
export function filterVerifiedImpressions(candidates = [], {
  existingImpressions = [],
  recentUserMessages = null,
  userId = '',
  enabled = true
} = {}) {
  const existingSet = new Set(
    (Array.isArray(existingImpressions) ? existingImpressions : [])
      .map((e) => compactText(typeof e === 'string' ? e : e?.content))
      .filter(Boolean)
  );
  const kept = [];
  const rejected = [];
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    const text = normalizeText(typeof raw === 'string' ? raw : raw?.content);
    if (!text) continue;
    if (existingSet.has(compactText(text))) {
      kept.push(raw);
      continue;
    }
    const check = verifyPersonImpression({
      content: text,
      userId,
      recentUserMessages,
      enabled
    });
    if (check.ok) kept.push(raw);
    else rejected.push({ content: text, code: check.code, reason: check.reason });
  }
  return { kept, rejected };
}
