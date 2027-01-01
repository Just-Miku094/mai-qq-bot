import { isPlainObject } from '../../core/config-merge.js';
import { catalogEntry } from '../../core/provider-credentials.js';
import { MAGPIE_PROVIDER_ID, normalizeMagpieConfig, resolveMagpieApiKey } from '../../core/magpie-provider.js';
import { prepareMemberNotes, verifyMemberNotes } from '../../core/member-notes.js';

// 动态网关目录不在 config.providers 内。只接受当前配置下成功读取过的模型，
// 写入队列里不再向网关发请求。读取失败也要撤销上次的可选名单。
const gatewayModels = new WeakMap();
export function rememberMemoryCatalog(config, live) {
  gatewayModels.set(config, { models: new Set(live.status?.ok ? live.provider?.models : []) });
}

function invalid() {
  throw Object.assign(new Error('请刷新目录后选择有效的记忆整理模型。'), { code: 'MEMORY_INVALID' });
}

export function prepareNoteChanges(current, patch) {
  if (Object.hasOwn(patch, 'memberNotes')) patch.memberNotes = prepareMemberNotes(current, patch.memberNotes);
}

export function verifyNoteChanges(current, patch, planned) {
  verifyMemberNotes(patch, planned);
  if (!Object.hasOwn(patch, 'memory')) return;
  const input = patch.memory;
  if (!isPlainObject(input)) invalid();
  const replace = Object.hasOwn(input, '__replace__');
  if (replace && (!isPlainObject(input.__replace__) || Object.keys(input).length !== 1)) invalid();
  const fields = replace ? input.__replace__ : input;
  const target = planned.memory;
  const keys = ['provider', 'model', 'useChatModel'];
  if (!replace && !keys.some(k => Object.hasOwn(fields, k))) return;
  for (const key of keys) {
    if (!Object.hasOwn(fields, key)) continue;
    if (typeof fields[key] !== (key === 'useChatModel' ? 'boolean' : 'string') || fields[key] !== target?.[key]) invalid();
  }
  const { provider, model } = target || {};
  if (!provider && !model && target?.useChatModel !== false) return;
  if (!provider || !model) invalid();
  if (provider === MAGPIE_PROVIDER_ID) {
    const gateway = normalizeMagpieConfig(planned.magpie);
    const catalog = gatewayModels.get(current);
    const before = normalizeMagpieConfig(current.magpie);
    if (!gateway.enabled || !before.enabled || gateway.baseUrl !== before.baseUrl
      || resolveMagpieApiKey(current) !== resolveMagpieApiKey(planned)
      || !catalog?.models.has(model)
      || (catalog.retained && !keys.every(k => target[k] === current.memory?.[k]))) invalid();
    // 即时选模后普通保存会原样带回这三个字段。只把已核验的选择延续到本次落盘快照，
    // 不传递其余可选项。更换目标或重新读取目录时必须重新核验。
    return next => {
      if (keys.every(k => target[k] === next.memory?.[k]) && !gatewayModels.has(next)
          && normalizeMagpieConfig(next.magpie).baseUrl === gateway.baseUrl
          && resolveMagpieApiKey(next) === resolveMagpieApiKey(planned)) {
        gatewayModels.set(next, { models: new Set([model]), retained: true });
      }
    };
  }
  const before = catalogEntry(current, provider);
  const after = catalogEntry(planned, provider);
  if (![before, after].every(p => Array.isArray(p?.models) && p.models.includes(model))
    || before.baseURL !== after.baseURL) invalid();
}
