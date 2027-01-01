import { isPlainObject } from '../../core/config-merge.js';

const text = value => typeof value === 'string' ? value.trim() : '';
const typeOf = p => (p?.type || 'openai').toLowerCase();
const keyOf = p => text(p?.apiKey) === '******' ? '' : text(p?.apiKey);

function invalid() {
  throw new Error('请核对搜索服务标识、地址、类型和密钥归属');
}

// 与 customSearchRequest 对齐。旧条目省略 type 时按 JSON 接口处理。
// 保留路径大小写、查询参数和端口，不能仅凭 id、域名或展示名称继承密钥。
function sameTarget(a, b) {
  return typeof (a?.type ?? '') === 'string' && typeof (b?.type ?? '') === 'string'
    && typeOf(a) === typeOf(b) && a?.baseUrl === b?.baseUrl;
}

export function validSearchEndpoint(entry) {
  if (!isPlainObject(entry) || typeof (entry.type ?? '') !== 'string'
    || !['openai', 'bing'].includes(typeOf(entry)) || !text(entry.baseUrl)) return false;
  try {
    const url = new URL(entry.baseUrl);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

export function restoreSearchKey(next, previous, replacing = true) {
  delete next.hasApiKey;
  if (keyOf(next)) return;
  if (replacing && keyOf(previous) && sameTarget(previous, next)) next.apiKey = previous.apiKey;
  else delete next.apiKey;
}

// webSearch.providers 是整表替换。只给唯一且目标没变的 id 恢复占位值。
// 异常输入留给 checkSearchProviders 对照原始请求拒绝，不能过滤掉坏行后写回剩余项。
export function restoreSearchProviders(submitted, stored) {
  const saved = new Map();
  for (const item of Array.isArray(stored) ? stored : []) {
    if (text(item?.id)) saved.set(item.id, saved.has(item.id) ? null : item);
  }
  return submitted.map(item => {
    if (!isPlainObject(item)) return item;
    const next = { ...item };
    restoreSearchKey(next, saved.get(next.id));
    return next;
  });
}

function indexById(list) {
  if (!Array.isArray(list)) invalid();
  const map = new Map();
  for (const item of list) {
    if (!text(item?.id) || item.id !== text(item.id) || map.has(item.id)) invalid();
    map.set(item.id, item);
  }
  return map;
}

// webSearch() 会把整个 provider 转为小写。列表标识不一致时不能回退到旧单槽。
export function listedSearchTarget(ws, provider) {
  if (typeof provider !== 'string' || !provider.startsWith('custom:') || !Array.isArray(ws?.providers)) return false;
  const id = provider.slice('custom:'.length);
  if (!id || id !== id.trim()) return false;
  const matches = ws.providers.filter(p => String(p?.id) === id);
  return matches.length === 1 && matches[0]?.id === id && validSearchEndpoint(matches[0]);
}

function checkKey(previous, planned, input, known) {
  if (!isPlainObject(input)) invalid();
  for (const field of ['apiKey', 'baseUrl', 'type']) {
    if (Object.hasOwn(input, field) && typeof input[field] !== 'string') invalid();
  }
  const key = keyOf(planned);
  const entered = keyOf(input);
  const unchanged = previous && sameTarget(previous, planned);
  if (entered && entered !== key) invalid();
  if (!unchanged && keyOf(previous) && !entered) invalid();
  if (!key) return;
  if (!validSearchEndpoint(planned)) invalid();
  if (unchanged && key === keyOf(previous)) return;
  if (!entered || known.has(key)) invalid();
}

export function checkSearchProviders(current, planned, rawPatch) {
  if (!Object.hasOwn(rawPatch, 'webSearch')) return;
  const raw = rawPatch.webSearch?.__replace__ ?? rawPatch.webSearch;
  if (!isPlainObject(raw)) invalid();
  const before = current.webSearch || {};
  const after = planned.webSearch || {};
  const saved = before.providers ?? [];
  const known = new Set([...Object.values(before), ...(Array.isArray(saved) ? saved : [])].map(keyOf).filter(Boolean));
  for (const field of ['accessToken', 'httpAccessToken']) known.add(text(current.onebot?.[field]));
  for (const name of ['DEEPSEEK_API_KEY', 'ZHIPU_API_KEY', 'BOCHA_API_KEY', 'BAIDU_SEARCH_API_KEY',
    'METASO_API_KEY', 'DOUBAO_SEARCH_API_KEY', 'TAVILY_API_KEY']) known.add(text(process.env[name]));
  if (Object.hasOwn(rawPatch.webSearch, '__replace__') && saved.length && !Object.hasOwn(raw, 'providers')) invalid();
  if (Object.hasOwn(raw, 'providers')) {
    const previous = indexById(saved);
    const next = indexById(after.providers);
    const fields = indexById(raw.providers);
    if (fields.size !== next.size) invalid();
    for (const [id, entry] of next) {
      if (!validSearchEndpoint(entry)) invalid();
      checkKey(previous.get(id), entry, fields.get(id), known);
    }
  }
  if (Object.hasOwn(raw, 'custom')) {
    const fields = raw.custom?.__replace__ ?? raw.custom;
    checkKey(before.custom, after.custom, fields, known);
  }
  const provider = after.provider ?? 'bing';
  if (typeof provider !== 'string') invalid();
  if (provider.toLowerCase().startsWith('custom:')
    && (provider !== provider.toLowerCase() || !listedSearchTarget(after, provider))) invalid();
}
