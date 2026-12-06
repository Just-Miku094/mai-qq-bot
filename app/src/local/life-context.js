// [native-autonomy] Maintained directly in /mnt/data/qq-agent/app git repo.
import fs from 'node:fs';

// Progressive "what are you doing" matcher:
// Matches explicit 2nd-person/02 ("你在干嘛", "02现在在做什么呢", "你干嘛呢")
// or clause-initial omitted-subject ("在干嘛", "干嘛呢", "下午好，在忙啥呢"),
// while rejecting 3rd-person/plural ("他在干嘛", "你们在干嘛"), purpose-clauses ("买这个做什么呢"),
// generic small talk ("吃什么", "好无聊", "在不在"), and quoted headers.
const PROG_DOING = '(?:在\\s*(?:干嘛|干什么|干啥|做什么|做啥|忙什么|忙啥)|(?:干嘛|忙啥|做啥|干啥)呢)';
const ASK_WHAT_DOING_RE = new RegExp(
  `(?:(?:你(?!们)|02|零二|Zero\\s*Two)(?:现在|此刻|这会儿|今天|刚刚|正|最近|\\s)*${PROG_DOING})` +
  `|(?:(?:^|[\\s，,。！!？?～~、；;：:])(?:现在|此刻|这会儿|今天|刚刚|正|最近)?\\s*${PROG_DOING})`,
  'i'
);

export function isAskingWhatDoing(rawText = '') {
  const cleaned = String(rawText || '')
    .replace(/\[引用[^\]]*\]/g, ' ')
    .replace(/@\S+/g, ' ')
    .trim();
  if (!cleaned) return false;
  return ASK_WHAT_DOING_RE.test(cleaned);
}

export function dormLifeContext(arg = {}) {
  try {
    const opts = typeof arg === 'number' ? { now: arg } : (arg && typeof arg === 'object' ? arg : {});
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const entries = Array.isArray(opts.triggerEntries) ? opts.triggerEntries : [];
    const tText = String(opts.triggerText ?? entries.map((e) => String(e?.text || '')).join('\n'));

    // Zero-sync policy: if nobody explicitly asks what she is doing right now, sync NOTHING.
    if (!isAskingWhatDoing(tText)) return '';

    const file = '/mnt/data/qq-agent/life-data/context.json';
    const st = fs.statSync(file);
    if (st.size > 8192 || now - st.mtimeMs > 180000) return '';
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (s?.enabled !== true) return '';
    return typeof s.text === 'string' ? s.text.slice(0, 700) : '';
  } catch {
    return '';
  }
}
