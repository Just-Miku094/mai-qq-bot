// 管理员能力的装配层：把 action store / send / inbox / status / commands 接在一起，
// 并负责把回复发回管理员私聊（正常走发送队列，暂停/观察模式下退回 OneBot HTTP）。
import { adminOwnerUin } from '../core/config.js';
import { sendOwnerText } from '../core/notify-owner.js';
import { createActionStore } from './actions.js';
import { createCommandService } from './commands.js';
import { createGroupCommandService } from './group-commands.js';
import { createInbox } from './inbox.js';
import { createSendService } from './send.js';
import { createStatusService } from './status.js';
import { setAdminServices } from './index.js';

export function createAdminServices({
  dataDir, store, sender, onebot, effects, pluginRegistry,
  getIdentityPilot, getConfig, getMcp, getOrchestrator = () => null, getGroupGame = () => null,
  log = () => {}
} = {}) {
  const config = getConfig;
  const logLine = log;
  if (!dataDir || !store || !sender || !onebot || !effects || !getConfig) {
    throw new Error('createAdminServices 缺少依赖');
  }
  const actions = createActionStore({ dataDir });
  const send = createSendService({
    dataDir, store, sender, onebot, effects, actions, getConfig, log
  });
  const inbox = createInbox({
    dataDir, actions, getPluginRegistry: () => pluginRegistry,
    getIdentityPilot, getConfig
  });
  const status = createStatusService({
    dataDir, store, onebot, getConfig,
    getPlugins: () => pluginRegistry,
    getMcp,
    actions
  });

  async function replyOwner(text) {
    const cfg = config();
    const owner = adminOwnerUin(cfg);
    if (!/^\d{5,15}$/.test(owner || '')) return;
    const body = String(text || '').slice(0, 4000);
    if (!body) return;
    try {
      await sender.sendTextBatch(`private:${owner}`, [body], { persona: false });
      return;
    } catch (error) {
      // 暂停/观察模式/非活跃时段下 sender 会拒绝；管理员的状态/审批回复仍应送达。
      const onebotCfg = cfg.onebot || {};
      const fallback = await sendOwnerText({
        httpPort: Number(onebotCfg.httpPort) || 3390,
        httpUrl: String(onebotCfg.httpUrl || ''),
        token: String(onebotCfg.httpAccessToken || onebotCfg.accessToken || ''),
        ownerUin: owner,
        text: body
      }).catch((cause) => ({ ok: false, detail: String(cause?.message ?? cause) }));
      if (!fallback.ok) logLine('[admin] 管理员回复发送失败：', fallback.detail || error?.message || error);
    }
  }

  const commands = createCommandService({
    send, inbox, status, actions, getConfig, reply: replyOwner, log
  });
  const groupCommands = createGroupCommandService({
    getConfig: config,
    getStatus: () => status,
    getOrchestrator,
    getGroupGame,
    send: (chatKey, text) => sender.sendTextBatch(chatKey, [text], {}),
    log: logLine
  });

  async function handlePrivateMessage(event) {
    if (event?.post_type !== 'message' || event?.message_type !== 'private') return false;
    const result = await commands.handle(event);
    if (!result?.handled) return false;
    if (result.reply) await replyOwner(result.reply);
    return true;
  }

  async function handleGroupMessage(message) {
    return groupCommands.handleGroupMessage(message);
  }

  async function decideFriend({ decision, target = '', remark = '', actor = '' } = {}) {
    const identity = getIdentityPilot?.();
    if (!identity?.listIncomingFriendRequests || !identity?.decideIncomingFriendRequest) {
      throw new Error('好友审批服务当前不可用');
    }
    const pending = identity.listIncomingFriendRequests({ status: 'pending', limit: 50 });
    const q = String(target || '').trim();
    let hit = null;
    if (q) {
      hit = pending.find((r) => String(r.id).toLowerCase() === q.toLowerCase()
        || String(r.userId) === q
        || (r.primaryName && String(r.primaryName).includes(q)));
    } else if (pending.length === 1) {
      hit = pending[0];
    } else if (pending.length > 1) {
      throw new Error(`当前有 ${pending.length} 条待审批好友请求，请指定申请人 QQ 号或编号`);
    }
    if (!hit) throw new Error(q ? `未找到匹配「${q}」的待审批好友请求` : '当前没有待审批的好友请求');
    return await identity.decideIncomingFriendRequest(hit.id, decision, {
      decidedBy: String(actor || adminOwnerUin(config()) || 'admin'),
      remark: String(remark || '').trim().slice(0, 40)
    });
  }

  const services = {
    actions, send, inbox, status, commands, groupCommands, replyOwner, handlePrivateMessage, handleGroupMessage, decideFriend
  };
  setAdminServices(services);
  return services;
}
