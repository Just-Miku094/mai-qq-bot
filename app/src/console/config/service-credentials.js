import { DEFAULT_CONFIG } from '../../core/config-defaults.js';
import { isPlainObject } from '../../core/config-merge.js';
import { sectionBody } from './form-fields.js';

const environment = {
  deepseek: 'DEEPSEEK_API_KEY', zhipu: 'ZHIPU_API_KEY', bocha: 'BOCHA_API_KEY',
  baidu: 'BAIDU_SEARCH_API_KEY', metaso: 'METASO_API_KEY',
  doubao: 'DOUBAO_SEARCH_API_KEY', tavily: 'TAVILY_API_KEY'
};
export const SEARCH_CREDENTIAL_FIELDS = Object.keys(environment);
const text = value => typeof value === 'string' ? value.trim() : '';
const input = value => text(value) === '******' ? '' : text(value);

// A masked form can also submit a replacement object, where deleting the
// placeholder alone loses the saved value. Never copy an environment secret
// or the inherited WS token into a persisted field.
function keepStored(node, key, saved, replacing) {
  if (!isPlainObject(node) || input(node[key])) return;
  if (replacing && saved?.[key]) node[key] = saved[key];
  else delete node[key];
}

export function restoreServiceCredentials(patch, current) {
  const bot = sectionBody(patch.onebot);
  keepStored(bot, 'accessToken', current.onebot, bot !== patch.onebot);
  keepStored(bot, 'httpAccessToken', current.onebot, bot !== patch.onebot);
  const search = sectionBody(patch.webSearch);
  if (!isPlainObject(search)) return;
  for (const name of SEARCH_CREDENTIAL_FIELDS) {
    const saved = current.webSearch?.[name];
    if (!Object.hasOwn(search, name) && search !== patch.webSearch && saved?.apiKey) {
      search[name] = structuredClone(saved);
    }
    const node = sectionBody(search[name]);
    keepStored(node, 'apiKey', saved, search !== patch.webSearch || node !== search[name]);
  }
}

function fieldsOf(node, names, refuse) {
  const body = sectionBody(node);
  if (!isPlainObject(body) || Object.hasOwn(body, '__replace__')) refuse();
  for (const name of names) if (Object.hasOwn(body, name) && typeof body[name] !== 'string') refuse();
  return body;
}

// Match the URLs actually used by the adapters. WS and Tavily preserve a
// trailing slash. DeepSeek may try both URLs with the very same credential.
function destination(service, value) {
  const ws = service === 'wsUrl';
  const fallback = ws || service === 'httpUrl'
    ? DEFAULT_CONFIG.onebot[service] : DEFAULT_CONFIG.webSearch[service].baseUrl;
  let raw = value || fallback;
  if (typeof raw !== 'string') return '';
  if (service === 'deepseek') raw = raw.trim();
  if (!(ws ? /^wss?:\/\/[^/]/i : /^https?:\/\/[^/]/i).test(raw)
    || /[\s\\#]|%(?:2f|5c|2e|25|00)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(raw)
    || raw.split('/')[2].includes('@') || (!ws && raw.includes('?'))) return '';
  if (!ws && service !== 'tavily') raw = raw.replace(/\/+$/, '');
  try {
    if (service !== 'deepseek') return new URL(raw).href;
    const root = raw.replace(/\/responses$/i, '');
    const tools = root + (/\/v1$/i.test(root) ? '' : '/v1') + '/tools/search';
    const responses = /\/responses$/i.test(raw) ? raw : raw + '/responses';
    return JSON.stringify([new URL(tools).href, new URL(responses).href]);
  } catch { return ''; }
}

export function checkServiceCredentials(current, planned, raw, refuse) {
  if (!Object.hasOwn(raw, 'webSearch') && !Object.hasOwn(raw, 'onebot')) return;
  const previous = current.webSearch;
  const bot = current.onebot;
  const known = new Set([text(bot?.accessToken), text(bot?.httpAccessToken), text(previous?.custom?.apiKey)]);
  for (const name of SEARCH_CREDENTIAL_FIELDS) {
    known.add(text(previous?.[name]?.apiKey));
    known.add(text(process.env[environment[name]]));
  }
  if (Array.isArray(previous?.providers)) for (const item of previous.providers) known.add(text(item?.apiKey));

  // An explicit value already known to another service is not a new grant.
  // Compare each consumer separately, including dormant search adapters.
  function check(service, before, after, priorValue, value, submitted) {
    // Existing hand-edited arrays may stringify to a nonempty secret at runtime.
    if (value != null && typeof value !== 'string') refuse();
    const key = text(value);
    const direct = input(submitted);
    if (direct && key !== direct) refuse();
    if (!key) return;
    const same = key === text(priorValue);
    if (same && before === after) return;
    const to = destination(service, after);
    if (!to) refuse();
    if (same && destination(service, before) === to) return;
    if (direct !== key || known.has(key)) refuse();
  }

  if (Object.hasOwn(raw, 'onebot')) {
    const fields = fieldsOf(raw.onebot, ['accessToken', 'httpAccessToken', 'wsUrl', 'httpUrl'], refuse);
    const next = planned.onebot;
    check('wsUrl', bot?.wsUrl, next.wsUrl, bot?.accessToken, next.accessToken, fields.accessToken);
    check('httpUrl', bot?.httpUrl, next.httpUrl, bot?.httpAccessToken || bot?.accessToken,
      next.httpAccessToken || next.accessToken, next.httpAccessToken ? fields.httpAccessToken
        : fields.accessToken);
  }
  if (Object.hasOwn(raw, 'webSearch')) {
    const search = fieldsOf(raw.webSearch, [], refuse);
    for (const name of SEARCH_CREDENTIAL_FIELDS) {
      const supplied = Object.hasOwn(search, name);
      if (!supplied && search === raw.webSearch) continue;
      // deepMerge only interprets __replace__ at the outer replacement.
      if (search !== raw.webSearch && Object.hasOwn(search[name] || {}, '__replace__')) refuse();
      const fields = supplied ? fieldsOf(search[name], ['apiKey', 'baseUrl'], refuse) : {};
      const before = previous?.[name];
      const after = planned.webSearch?.[name];
      const env = process.env[environment[name]];
      check(name, before?.baseUrl, after?.baseUrl, before?.apiKey || env, after?.apiKey || env, fields.apiKey);
    }
  }
}
