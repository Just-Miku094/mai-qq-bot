import { isPlainObject } from '../../core/config-merge.js';
import { sanitizeConfigSecrets } from '../../core/secret-keys.js';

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
  // webSearch：自定义搜索服务列表 providers 是**密钥数组**，而 deepMerge 对数组是整体替换 ——
  // 界面回传的是脱敏副本（apiKey 被删、hasApiKey 被加），直接提交会把每家的 Key 冲掉
  // （2026-10-03 全量审查）。这里按 id 与服务端对齐：客户端没带新值就沿用服务端那把。
  if (patch?.webSearch && typeof patch.webSearch === 'object') {
    const wsBody = sectionBody(patch.webSearch);
    if (Array.isArray(wsBody.providers)) {
      const stored = new Map((cfgNow.webSearch?.providers || [])
        .map((item) => [String(item?.id || ''), item]));
      wsBody.providers = wsBody.providers
        .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
        .map((item) => {
          const next = { ...item };
          delete next.hasApiKey;
          const submitted = String(next.apiKey ?? '').trim();
          if (!submitted || submitted === '******') {
            const prev = stored.get(String(next.id || ''));
            if (prev && String(prev.apiKey || '').trim()) next.apiKey = prev.apiKey;
            else delete next.apiKey;
          }
          return next;
        });
    }
    // 派生位（sanitize 生成的 hasApiKey）由 migrateConfig 统一剔 —— 它是所有写入路径的必经口，
    // 路由层再剥一遍是冗余（同一语义写两处，反而会让人以为两边口径不同）。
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
