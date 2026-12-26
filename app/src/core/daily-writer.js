// 每日动态仅持久化模型、思考意图与所属通道。密钥和执行命令始终由原有连接层管理。
import { activeProvider, effectiveThinkingRaw, hostOf, isAcpApi, isAnthropicApi, normalizeThinkingIntent, thinkingLevelsFor } from './provider-presets.js';
import { isPlainObject } from './config-merge.js';

const effortSuffix = /-(low|medium|high|xhigh|max)$/i;
const invalid = (message) => Object.assign(new Error(message), { httpStatus: 400 });

function channel(api) {
  if (isAcpApi(api)) return 'acp';
  const protocol = isAnthropicApi(api) ? 'anthropic' : 'http';
  return protocol + ':' + hostOf(api?.baseUrl);
}

function inherited(cfg) {
  const api = cfg.api || {};
  const acp = isAcpApi(api);
  const model = String((acp && api.acp?.model) || api.model || '').trim();
  const raw = effectiveThinkingRaw(api, activeProvider(cfg).host);
  const suffix = acp && model.match(effortSuffix);
  const intent = suffix ? suffix[1].toLowerCase() : normalizeThinkingIntent(raw, 'write');
  // ACP 的旧模型名可能自带思考后缀，优先级高于 write。独立模式把它拆成两个字段。
  return {
    mode: 'fixed', channel: channel(api), model: suffix ? model.slice(0, -suffix[0].length) : model,
    thinking: (acp && intent === 'off') || (!acp && isAnthropicApi(api)) ? 'on' : intent
  };
}

function validateWriter(writer) {
  if (!isPlainObject(writer)) throw invalid('每日动态的模型配置格式不正确');
  if (writer.mode === 'follow') return { mode: 'follow' };
  if (writer.mode !== 'fixed') throw invalid('请为每日动态选择独立模型或跟随主对话');
  const model = typeof writer.model === 'string' ? writer.model.trim() : '';
  const acp = writer.channel === 'acp';
  if (!model || model.length > 160 || /[\s<>"'?#]/u.test(model) || model.includes('://')
    || Array.from(model).some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) {
    throw invalid('请填写有效的每日动态模型 ID，请勿填写接口地址');
  }
  if (writer.channel?.startsWith('anthropic:') && writer.thinking !== 'on') throw invalid('当前通道由模型 ID 决定思考档位，请使用通道默认');
  if (acp && effortSuffix.test(model)) throw invalid('请去掉 ACP 模型名末尾的思考档位，改用单独的档位设置');
  if (!['on', 'low', 'medium', 'high', 'max', acp ? 'xhigh' : 'off'].includes(writer.thinking)) {
    throw invalid('每日动态的思考档位不正确');
  }
  return { mode: 'fixed', channel: writer.channel, model, thinking: writer.thinking };
}

// 旧配置没有 writer，保持现有请求路径。第一次换模型或调整公共写作档位时，
// 与该次更改一起原子地保留旧选择，含预设、窄补丁和聊天模型自动替换链。
export function prepareDailyWriter(previous, next, patch) {
  const section = patch.dailyMoments?.__replace__ ?? patch.dailyMoments;
  if (isPlainObject(section) && Object.hasOwn(section, 'writer')) {
    const writer = next.dailyMoments?.writer;
    const expected = channel(next.api);
    if (!isPlainObject(writer)) throw invalid('每日动态的模型配置格式不正确');
    if (writer.mode === 'fixed' && writer.channel && writer.channel !== expected) {
      throw invalid('模型通道已变更，请刷新页面后重新选择每日动态模型');
    }
    next.dailyMoments.writer = validateWriter({ ...writer, channel: expected });
    return;
  }
  if (previous.dailyMoments?.writer !== undefined) {
    next.dailyMoments.writer = structuredClone(previous.dailyMoments.writer);
    return;
  }
  const before = inherited(previous);
  const after = inherited(next);
  if (before.model && (before.model !== after.model || before.channel !== after.channel || before.thinking !== after.thinking)) {
    next.dailyMoments.writer = before;
  }
}

export function dailyWriterView(cfg) {
  const base = inherited(cfg);
  const acp = base.channel === 'acp';
  const levels = acp ? ['low', 'medium', 'high']
    : isAnthropicApi(cfg.api) ? [] : thinkingLevelsFor(activeProvider(cfg).serviceId, cfg.api?.thinkingParams);
  const current = cfg.dailyMoments?.writer;
  const view = { ...base, mode: 'auto', levels, error: '' };
  if (current === undefined) return view;
  try {
    const writer = validateWriter(current);
    if (writer.mode === 'fixed' && writer.channel !== base.channel) {
      throw invalid('模型通道已变更，请重新选择每日动态模型或改为跟随主对话。确认前不会生成动态。');
    }
    return { ...view, ...writer };
  } catch (error) {
    return { ...view, mode: 'invalid', error: error.message };
  }
}

export function dailyWriterRequest(view) {
  if (view.error) throw invalid(view.error);
  if (view.mode !== 'fixed') return null;
  return { model: view.model, thinking: view.thinking, channel: view.channel };
}

export function applyDailyWriter(api, writer) {
  if (channel(api) !== writer.channel) throw invalid('模型通道已变更，本次动态生成已停止');
  const model = writer.model;
  return { ...api, model, ...(isAcpApi(api) ? { acp: { ...api.acp, model } } : {}) };
}
