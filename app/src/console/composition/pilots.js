import fs from 'node:fs';
import { AutoUpdateManager } from '../../auto-update.js';
import { DATA_DIR, ROOT, adminOwnerUin, getConfig, identityPilotEnabled, incidentPilotEnabled, slangPilotEnabled, updateConfig } from '../../core/config.js';
import { idList } from '../../core/list.js';
import { computeSafePrivateAllowPatch, formatZeroTwoFriendRequestNotice, lookupApplicantContext } from '../../identity/friend-request-ux.js';
import { IdentityPilotManager, inactiveIdentityPilotStatus } from '../../identity/identity-pilot.js';
import { IncidentPilotManager, inactiveIncidentPilotStatus, incidentDatabasePath } from '../../pilots/incident-pilot.js';
import { SlangPilotManager, inactiveSlangPilotStatus } from '../../pilots/slang-pilot.js';
import { AssetObserver } from '../asset-observer.js';

// One owner for the three optional instances. Routes look them up on every request.
export function createConsolePilots({
  onebot, store, sessions, emit, log, moduleLog, autoUpdateOptions, stickers, memory
}) {
  let incidentPilot = null;
  let incidentPilotError = '';
  let identityPilot = null;
  let identityPilotError = '';

  function createIncidentPilot() {
    return new IncidentPilotManager({
      dataDir: DATA_DIR,
      config: getConfig,
      emit,
      log,
      notifyAvailable: () => onebot.connected === true,
      notify: async (incident, ownerUin) => {
        const userId = String(ownerUin || '').trim();
        if (!onebot.connected) {
          throw Object.assign(new Error('OneBot 未连接，告警等待发送'), {
            beforeWrite: true
          });
        }
        const severity = {
          critical: '严重',
          error: '错误',
          warning: '警告',
          info: '信息'
        }[incident.severity] || incident.severity;
        const text = [
          '【实验功能 · QQ Agent 异常】',
          `等级：${severity}`,
          `模块：${incident.source}`,
          ...(incident.chatKey ? [`会话：${incident.chatKey}`] : []),
          `结果：${incident.message}`,
          `次数：${incident.count}`,
          `编号：${incident.id}`,
          '',
          '处理入口：控制台 → 异常'
        ].join('\n');
        const data = await onebot.sendText('private', userId, text);
        store.appendSelf(`private:${userId}`, {
          mid: data?.message_id ?? null,
          ts: Date.now(),
          text
        });
        emit('chat-update', `private:${userId}`);
      }
    });
  }
  function incidentPilotStatus() {
    return incidentPilot?.status() || inactiveIncidentPilotStatus({
      enabled: incidentPilotEnabled(),
      error: incidentPilotError
    });
  }
  function syncIncidentPilot() {
    if (!incidentPilotEnabled()) {
      if (!incidentPilot && fs.existsSync(incidentDatabasePath(DATA_DIR))) {
        incidentPilot = createIncidentPilot();
        incidentPilot.openExisting();
      }
      return incidentPilotStatus();
    }
    incidentPilot ||= createIncidentPilot();
    try {
      const status = incidentPilot.start();
      incidentPilot.resumeNotifications();
      incidentPilotError = '';
      return status;
    } catch (error) {
      incidentPilotError = String(error?.message ?? error);
      throw error;
    }
  }
  function identityPilotStatus() {
    return identityPilot?.status() || inactiveIdentityPilotStatus({
      enabled: identityPilotEnabled(),
      error: identityPilotError
    });
  }

  async function sendIdentityAdminText(ownerUin, text, signal) {
    const userId = String(ownerUin || '').trim();
    if (!/^\d{5,15}$/.test(userId)) throw new Error('管理员 QQ 配置无效');
    const data = await onebot.sendText('private', userId, text, { signal });
    store.appendSelf(`private:${userId}`, {
      mid: data?.message_id ?? null,
      ts: Date.now(),
      text
    });
    emit('chat-update', `private:${userId}`);
    return data;
  }
  const autoUpdate = new AutoUpdateManager({
    appDir: autoUpdateOptions.appDir || ROOT,
    dataDir: DATA_DIR,
    config: getConfig,
    updateConfig,
    emit,
    log,
    notifyAvailable: () => onebot.connected === true,
    // 与异常告警同口径：连协议端都没连上 = **确定没发出去**（带 beforeWrite，保留 pending 等重连后重发）；
    // 已经在发送中失败的（超时/业务拒绝）属于"结果未知"，只记 deliveryUnknown、不自动重发
    // —— 否则 pending 会一直留着，30 秒一次的定时器把同一条失败通知反复发给管理员。
    notify: async (text, ownerUin) => {
      if (!onebot.connected) {
        throw Object.assign(new Error('OneBot 未连接，更新失败通知等待发送'), { beforeWrite: true });
      }
      return sendIdentityAdminText(ownerUin, text);
    },
    ...(autoUpdateOptions.runSystemctl
      ? { runSystemctl: autoUpdateOptions.runSystemctl }
      : {})
  });
  async function syncIdentityPilot({ reindex = false, reconfigure = false } = {}) {
    if (!identityPilotEnabled()) {
      identityPilot?.stop();
      identityPilot = null;
      identityPilotError = '';
      return identityPilotStatus();
    }
    identityPilot ||= new IdentityPilotManager({
      store,
      onebot,
      sessions,
      emit,
      log: moduleLog('identity-pilot'),
      notifyFriendProposal: async (proposal, ownerUin, signal) => {
        const reasonLabels = {
          interest: '对这个人感兴趣',
          frequent: '聊得比较频繁',
          banter: '想继续互怼'
        };
        const verification = proposal.verificationMessage
          ? `\n验证消息：${proposal.verificationMessage}`
          : '';
        signal?.throwIfAborted();
        await sendIdentityAdminText(
          ownerUin,
          [
            '【实验功能 · 主动好友候选】',
            `对象：${proposal.primaryName || '未命名'}（${proposal.userId}）`,
            `来源：${proposal.sourceChatKey}`,
            `原因：${reasonLabels[proposal.reasonCode] || proposal.reasonCode}；${proposal.reason}`,
            `编号：${proposal.id}${verification}`,
            '',
            `回复“同意好友 ${proposal.id}”或“拒绝好友 ${proposal.id}”，也可以在控制台“设置 → 实验功能”审批。`,
            getConfig().identityPilot?.friendProposal?.activeDispatchEnabled === true
              ? '说明：批准后会通过 SnowLuma 实验协议发送申请；仅明确成功才标记已提交，结果未知时不会自动重试。'
              : '说明：主动发送实验开关未开启；批准后会进入待手动执行状态，不会伪报已发送。'
          ].join('\n'),
          signal
        );
      },
      notifyIncomingFriendRequest: async (request, ownerUin, signal) => {
        signal?.throwIfAborted();
        const cfgNow = getConfig();
        const ctx = lookupApplicantContext({ userId: request.userId, storeDb: store.db, identityStore: identityPilot?.identityStore });
        const pendingCount = identityPilot?.listIncomingFriendRequests?.({ status: 'pending', limit: 50 })?.length || 1;
        const openAllPrivate = cfgNow.allowAllWhenEmpty !== false && idList(cfgNow.allow?.private).length === 0;
        await sendIdentityAdminText(ownerUin, formatZeroTwoFriendRequestNotice(request, ctx, { pendingCount, openAllPrivate }), signal);
      },
      allowPrivateUser: async (userId, { clearDeny = true } = {}) => {
        const current = getConfig();
        const id = String(userId || '').trim();
        if (!/^\d{1,15}$/.test(id)) throw new Error('好友 QQ 号无效');
        const rawAllow = idList(current.allow?.private);
        const ownerNow = adminOwnerUin(current);
        const onlyOwnerLegacy = current.allowAllWhenEmpty !== false && Boolean(ownerNow) && rawAllow.length === 1 && rawAllow[0] === ownerNow;
        const existingAllow = onlyOwnerLegacy ? [] : rawAllow;
        // 「白名单留空时允许所有会话」生效且私聊白名单已留空 → 所有私聊本就全部放行，
        // 绝不能再把单个好友塞回 allow.private，否则空名单语义会直接反转为"仅允许这几人"。
        const keepEmptyAllowAll = current.allowAllWhenEmpty === true && existingAllow.length === 0;
        const computed = computeSafePrivateAllowPatch(current, id, { clearDeny, ownerUin: ownerNow });
        const patch = computed.patch;
        if (!keepEmptyAllowAll) {
          if (computed.mode !== 'kept_open_all') {
            patch.allow = { ...(current.allow || {}), private: [...new Set([...existingAllow, id])] };
          }
        }
        if (Object.keys(patch).length > 0) {
          updateConfig(patch);
          emit('status', { configUpdated: true, friendWhitelisted: id });
        }
        return computed;
      }
    });
    try {
      if (reconfigure && identityPilot.active) identityPilot.reconfigure();
      const status = reindex && identityPilot.active
        ? await identityPilot.reindex()
        : await identityPilot.start();
      identityPilotError = '';
      emit('identity-pilot-update', status);
      return status;
    } catch (error) {
      identityPilotError = String(error?.message ?? error);
      identityPilot?.stop();
      identityPilot = null;
      throw error;
    }
  }
  const assetObserver = new AssetObserver({
    stickers,
    memory,
    getIdentityPilot: () => identityPilot,
    getIdentityStatus: identityPilotStatus
  });
  let slangPilot = null;
  let slangPilotError = '';
  function slangPilotStatus() {
    return slangPilot?.status() || inactiveSlangPilotStatus({
      enabled: slangPilotEnabled(),
      error: slangPilotError
    });
  }
  async function syncSlangPilot() {
    if (!slangPilotEnabled()) {
      await slangPilot?.stop();
      slangPilot = null;
      slangPilotError = '';
      return slangPilotStatus();
    }
    slangPilot ||= new SlangPilotManager({
      assetObserver,
      chatStore: store,
      sessions,
      emit,
      log: moduleLog('slang-pilot'),
      notify: async (stage, discovery, ownerUin) => {
        const research = discovery.research || {};
        const lines = stage === 'pending-admission'
          ? [
              '【实验功能 · 黑话研究完成】',
              `词条：${discovery.displayTerm}`,
              `含义：${research.meaning || '不确定'}`,
              `范围：${research.recommendedScope === 'global-safe' ? '可全局使用' : '仅来源群'}`,
              `置信度：${Math.round((Number(research.confidence) || 0) * 100)}%`,
              `编号：${discovery.id}`,
              '',
              `回复“收录黑话 ${discovery.id}”或“拒绝收录 ${discovery.id}”。`
            ]
          : [
              '【实验功能 · 黑话研究候选】',
              `词条：${discovery.displayTerm}`,
              `来源：${discovery.scopeChatKey}`,
              `出现：${discovery.occurrenceCount} 次 / ${discovery.speakerCount} 人`,
              `编号：${discovery.id}`,
              '',
              `回复“研究黑话 ${discovery.id}”或“拒绝研究 ${discovery.id}”。`
            ];
        await sendIdentityAdminText(ownerUin, lines.join('\n'));
      }
    });
    try {
      const status = slangPilot.start();
      slangPilotError = '';
      emit('slang-pilot-update', status);
      return status;
    } catch (error) {
      slangPilotError = String(error?.message ?? error);
      await slangPilot?.stop();
      slangPilot = null;
      throw error;
    }
  }
  async function refreshIdentityAfterAssetMutation() {
    if (!identityPilot?.active) return;
    try {
      await identityPilot.reindex();
      emit('identity-pilot-update', identityPilot.status());
    } catch (error) {
      log(`[assets] 统一身份索引刷新失败：${String(error?.message ?? error)}`);
    }
  }

  function stopPilots(run) {
    const tasks = [
      run('identity', () => identityPilot?.stop()), run('slang', () => slangPilot?.stop()),
      run('incident', () => incidentPilot?.stop())
    ];
    identityPilot = slangPilot = incidentPilot = null;
    return tasks;
  }
  return {
    get incidentPilot() { return incidentPilot; },
    get identityPilot() { return identityPilot; },
    get slangPilot() { return slangPilot; },
    incidentPilotStatus, identityPilotStatus, slangPilotStatus,
    syncIncidentPilot, syncIdentityPilot, syncSlangPilot,
    sendIdentityAdminText, assetObserver, refreshIdentityAfterAssetMutation, autoUpdate, stopPilots
  };
}
