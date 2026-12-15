// 仅生成待人工确认的候选。规范化只用于比较，不改原文、证据哈希或会话边界。
function birthday(raw) {
  const parts = /^(?:(\d{4})[年./-])?(\d{1,2})[月./-](\d{1,2})[日号]?$/.exec(raw);
  if (!parts) return '';
  const [, y, m, d] = parts;
  const year = Number(y || 2000);
  const end = new Date(Date.UTC(year, Number(m), 0)).getUTCDate();
  if (year < 1000 || +m < 1 || +m > 12 || +d < 1 || +d > end) return '';
  return Number(m) + '月' + Number(d) + '日';
}

function field(text) {
  const match = /^(生日|出生日期|常住地|常住城市|惯用手|首选称呼|最喜欢的颜色|最爱的颜色|最爱颜色)(?:是|为|在|:)\s*(.{1,32})$/u.exec(text);
  if (match) {
    const [, name, value] = match;
    if (/^(?:不|没|非|无|未知|暂无)|[和与或、]|以及|之一|还是|也|但/u.test(value)) return null;
    if (/生日|出生/.test(name)) return { slot: '生日', value: birthday(value.replace(/\s/g, '')) };
    if (name === '惯用手') return handedness(value);
    if (/颜色/.test(name)) {
      if (!/^[\p{L}]{1,10}$/u.test(value)) return null;
      return { slot: '最喜欢的颜色', value: value.replace(/^([红橙黄绿青蓝紫黑白灰粉棕])色$/, '$1') };
    }
    if (/常住/.test(name)) return residenceClaim(value);
    return { slot: '首选称呼', value };
  }
  const residence = /^常住(?:在)?([\p{L}]{2,16})$/u.exec(text);
  if (residence && !/^(?:地|城市|地方)/.test(residence[1])) return residenceClaim(residence[1]);
  return handedness(text);
}

function residenceClaim(value) {
  if (!/^[\p{L}]{2,16}$/u.test(value) || /[和与或不没]|一带|附近|之间|工作|生活/.test(value)) return null;
  return { slot: '常住地', value: value.replace(/^(.{2,})市$/, '$1') };
}

function handedness(text) {
  const m = /^(?:是|惯用|习惯用)?([左右])(?:手|撇子)$/u.exec(text);
  return m ? { slot: '惯用手', value: m[1] + '手' } : null;
}

export function impressionClaim(raw) {
  if (raw.length > 100 || /[\r\n]/.test(raw)) return null;
  const normalized = raw.normalize('NFKC').trim().replace(/[。.]$/, '').trim();
  // 只接受同一个人、同一偏好、明确区分过去与现在的两句。省略宾语时必须只剩态度词。
  const change = /^(?:我)?(?:以前|过去|曾经|原来)([^,;]+)[,;]\s*(?:但|但是)?(?:我)?(?:现在|目前|如今)([^,;]+)$/u.exec(normalized);
  if (!change) return simpleClaim(normalized);
  const past = simpleClaim(change[1].trim());
  if (!past?.object || past.subject) return null;
  let current = change[2].trim();
  if (/^(?:已(?:经)?)?(?:喜欢|不喜欢|不再喜欢|讨厌|不爱|不再爱|爱|反感)了?$/u.test(current)) {
    current = current.replace(/^已(?:经)?/, '').replace(/了$/, '') + past.object;
  }
  const next = simpleClaim(current);
  return next?.slot === past.slot && next.value !== past.value ? { ...next, previous: past.value } : null;
}

function simpleClaim(raw) {
  const text = raw
    .replace(/^(?:我|本人|用户)(?:的)?\s*/u, '').replace(/^(?:现在|目前|如今)\s*/u, '');
  if (/[,;。?!、…]|可能|大概|也许|或许|好像|似乎|不确定|以前|过去|曾经|曾喜欢|曾爱|原来|当时|小时候|最近|暂时|据说|听说|如果|只要|有时|偶尔|有点|是否|吗$|吧$|呢$|的话|但是|而是|并非|不是|未必|并没有|不一定|不太|没那么|不怎么|不算|不讨厌|不反感/u.test(text)) return null;
  const fact = field(text);
  if (fact) return fact.value ? fact : null;

  // 显式人名须逐字一致，跳过并列、转述或双重否定。吃/喝只对明确的食物词省略，保留“喜欢看猫”等动作。
  const pref = /^([\p{L}\p{N}]{0,10}?)(?:很|非常|特别|真的|挺|比较|一直|已经)?(不再喜欢|不再爱|不喜欢|讨厌|不爱|反感|喜欢|喜爱|爱)\s*([\p{L}\p{N}· -]{1,36})$/u.exec(text);
  if (!pref) return null;
  const [, who, verb, rawObject] = pref;
  if (/[不没无非是否会想说听问让最也又更只曾再并或和与但还从别太才真比很的]/u.test(who)) return null;
  const object = rawObject.trim().replace(/了$/, '')
    .replace(/^吃(香菜|芒果|榴莲|辣椒|苹果)$/, '$1')
    .replace(/^喝(咖啡|奶茶|牛奶|可乐|绿茶|红茶)$/, '$1');
  if (!object || /[不没或与和但却]|喜欢|讨厌|反感|以及|还是|而且|只在|的时候|的人|的事|才会|最爱|因为|除非|除外|也行|也可以|要是/.test(object)) return null;
  return { subject: who, object, slot: ['偏好', who, object].filter(Boolean).join(' · '), value: /^(?:喜欢|喜爱|爱)$/.test(verb) ? '喜欢' : '不喜欢' };
}
