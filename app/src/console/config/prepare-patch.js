import { restoreServiceCredentials } from './service-credentials.js';
import { isPlainObject } from '../../core/config-merge.js';
import { restoreJsonFields, restoreIntegrations, sectionBody } from './form-fields.js';
import { prepareProviderKeys } from './provider-keys.js';

function stampPersonas(patch, cfgNow) {
  // 人设真的改了就打一个时间戳：提示词据此在接下来 24 小时里提醒模型
  // "历史里的旧口癖/自称不作数"（换卡后它会被自己的旧发言锚住，实测能锚一天以上）
  if (patch?.persona && typeof patch.persona === 'object') {
    const before = cfgNow.persona || {};
    const personaBody = sectionBody(patch.persona);
    // 时间戳只由服务端写：客户端送来的 changedAt 一律丢弃（否则可以伪造/永久压住"刚换过人设"的提醒）。
    // `__replace__` 形态必须删替换体里的字段；只删外层节点的话，替换体里的 changedAt 会照样生效。
    delete patch.persona.changedAt;
    delete personaBody.changedAt;
    const changed = ['roleText', 'templateId', 'behaviorProfile', 'customRules', 'botName',
      'selfNickname', 'participation']
      .some((key) => String(personaBody[key] ?? before[key] ?? '') !== String(before[key] ?? ''));
    if (changed) personaBody.changedAt = Date.now();
  }
  // 按群人设同理：哪个群的卡/正文变了，就给那个条目打时间戳（只影响该群，不误报全局）
  if (patch?.personaPerChat && typeof patch.personaPerChat === 'object') {
    const beforeMap = cfgNow.personaPerChat || {};
    const afterMap = patch.personaPerChat.__replace__ ?? patch.personaPerChat;
    if (afterMap && typeof afterMap === 'object' && !Array.isArray(afterMap)) {
      // 按键名排序后比较：保存时字段顺序会变（删了再赋值），用原生 JSON.stringify 会把
      // "没改"误判成"改了"，每保存一次都刷新 changedAt
      const stable = (value) => {
        const obj = { ...(value || {}) };
        delete obj.changedAt;
        return JSON.stringify(Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b))));
      };
      for (const [key, entry] of Object.entries(afterMap)) {
        if (!entry || typeof entry !== 'object') continue;
        delete entry.changedAt;                 // 时间戳只由服务端写
        const old = beforeMap[key];
        if (stable(entry) !== stable(old)) entry.changedAt = Date.now();
        else if (old?.changedAt) entry.changedAt = old.changedAt;
      }
    }
  }
}

export function isRemoteBinding(host) {
  return Boolean(host) && !['127.0.0.1', 'localhost', '::1'].includes(host);
}

// Only the parsed request body is mutated here. No reads from disk or process-wide config.
export function prepareConfigPatch(body, current, { stableJson, getBoundServerHost }) {
  const patch = isPlainObject(body) ? body : {};
  // These have dedicated endpoints. A stale settings form must not reset live progress.
  delete patch.modelReplacement;
  delete patch.runtime;
  if (isPlainObject(patch.server)) {
    if (isPlainObject(patch.server.__replace__) && isRemoteBinding(getBoundServerHost())) {
      return { error: '控制台正绑定在非回环地址上运行，整节替换 server 段会清空令牌且套接字不会重新绑定；请改用普通保存，或先停机改配置' };
    }
    const server = sectionBody(patch.server);
    delete server.token;
    delete server.hasToken;
  }
  restoreJsonFields(patch, current, stableJson);
  prepareProviderKeys(patch, current);
  stampPersonas(patch, current);
  restoreIntegrations(patch, current);
  restoreServiceCredentials(patch, current);
  return { patch };
}
