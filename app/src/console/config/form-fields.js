import { isPlainObject } from '../../core/config-merge.js';
import { sanitizeConfigSecrets } from '../../core/secret-keys.js';
import { restoreSearchKey, restoreSearchProviders } from './search-scope.js';

// 整节替换时，只有替换体会进入 deepMerge。普通局部保存仍用原节点。
export function sectionBody(node) {
  return isPlainObject(node) && isPlainObject(node.__replace__) ? node.__replace__ : node;
}

// 递归恢复脱敏表单的占位字段，用户显式输入的值始终优先。
function unmaskSubmitted(submitted, current) {
  // 数组也要逐元素回填：`{headers:[{authorization:…}]}` 这种形态，脱敏后元素里只剩
  // `hasAuthorization`，不回填就会带着占位整段替换掉真值 —— 真 Key 静默丢失
  //（2026-10-05 复审实测：__replace__ 提交后盘上只剩 hasAuthorization）。
  // 按下标配对是启发式：用户重排数组元素时可能把旧值填到别的元素上（占位键本来就是
  // 脱敏产物，宁可保错也不能丢）。
  if (Array.isArray(submitted)) {
    const curArr = Array.isArray(current) ? current : [];
    return submitted.map((item, i) => unmaskSubmitted(item, curArr[i]));
  }
  if (!submitted || typeof submitted !== 'object') return submitted;
  const cur = (current && typeof current === 'object' && !Array.isArray(current)) ? current : {};
  const out = { ...submitted };
  for (const key of Object.keys(out)) {
    const value = out[key];
    if (/^has[A-Z]/.test(key)) {
      const realKey = key.charAt(3).toLowerCase() + key.slice(4);
      // 大小写不敏感地找服务端真实键名：extraBody 里常见 `Authorization` / `X-Api-Key`，
      // 脱敏生成 hasAuthorization，反推出来却是小写 authorization —— 直接 hasOwn 匹配不到，
      // 真值不回填、占位也不删，最后整段 __replace__ 落盘，真实请求头被静默丢掉。
      const lower = realKey.toLowerCase();
      const currentKey = Object.keys(cur).find((k) => k.toLowerCase() === lower) || '';
      const submittedHasReal = Object.keys(out).some((k) => k.toLowerCase() === lower);
      // ⚠️ 提交里同时带了真值（用户在这个框里填了新 Key）时**真值优先**：无条件回填
      // 服务端旧值会把刚填的新 Key 悄悄丢掉（2026-10-04 复审 P2）。
      // 回填到**服务端真实键名**：extraBody 里的 `Authorization` / `X-Api-Key`
      // 大小写有语义，按占位名反推会改成小写（2026-10-31 盲审 P2）。
      if (!submittedHasReal && currentKey) out[currentKey] = structuredClone(cur[currentKey]);
      if (currentKey) delete out[key];
      continue;
    }
    if (value && typeof value === 'object' && Object.hasOwn(cur, key)) {
      out[key] = unmaskSubmitted(value, cur[key]);
    }
  }
  return out;
}

// 文本域可提交普通对象或 __replace__。原样回传的脱敏视图不算改动，避免写入 hasXxx。
export function restoreJsonFields(patch, current, stableJson) {
  for (const [section, fields] of [
    ['api', ['extraBody', 'thinkingParams']],
    ['imageGen', ['extraBody']]
  ]) {
    const body = sectionBody(patch[section]);
    if (!isPlainObject(body)) continue;
    if (!fields.some((field) => body[field] !== undefined)) continue;
    const saved = current[section] || {};
    const masked = sanitizeConfigSecrets({ [section]: saved })[section] || {};
    for (const field of fields) {
      const raw = body[field];
      if (raw === undefined) continue;
      const replace = isPlainObject(raw) && '__replace__' in raw;
      const submitted = replace ? raw.__replace__ : raw;
      if (stableJson(submitted) === stableJson(masked[field])) {
        delete body[field];
        continue;
      }
      const restored = unmaskSubmitted(submitted, saved[field]);
      if (replace) raw.__replace__ = restored;
      else body[field] = restored;
    }
  }
}

// ACP 和 MCP 的环境变量按键恢复，参数按位置恢复。用户主动清空、删除的值不补回。
function restoreProcessFields(target, saved) {
  if (isPlainObject(target.env) && saved.env) {
    for (const [k, v] of Object.entries(target.env)) {
      if (String(v) === '******' && saved.env[k]) target.env[k] = saved.env[k];
    }
  }
  if (Array.isArray(target.args) && Array.isArray(saved.args)) {
    target.args = target.args.map((v, i) => v === '******' && saved.args[i] ? saved.args[i] : v);
  }
}

export function restoreIntegrations(patch, cfgNow) {
  const search = sectionBody(patch?.webSearch);
  if (Array.isArray(search?.providers)) {
    search.providers = restoreSearchProviders(search.providers, cfgNow.webSearch?.providers);
  }
  // 旧单槽仍可由通用表单回传。整节替换不能丢掉同一目标的密钥。
  const custom = sectionBody(search?.custom);
  if (isPlainObject(custom)) {
    const replacing = search !== patch.webSearch || custom !== search.custom;
    restoreSearchKey(custom, cfgNow.webSearch?.custom, replacing);
  }
  const acp = sectionBody(patch.api)?.acp;
  if (isPlainObject(acp) && cfgNow.api?.acp) restoreProcessFields(acp, cfgNow.api.acp);
  const mcp = sectionBody(patch.mcp);
  if (!Array.isArray(mcp?.servers)) return;
  const stored = new Map((cfgNow.mcp?.servers || []).map((server) => [String(server?.id || ''), server]));
  for (const server of mcp.servers) {
    const prev = stored.get(String(server?.id || ''));
    if (!prev || !isPlainObject(server)) continue;
    server.env = { ...(server.env || {}) };
    restoreProcessFields(server, prev);
  }
}
