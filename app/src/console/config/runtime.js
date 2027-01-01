import { isDeepStrictEqual as equal } from 'node:util';
import { conversationConfigForChat, getConfigGeneration, identityPilotEnabled } from '../../core/config.js';
import { initPriceFeed, invalidatePriceFeed } from '../../pricing/price-feed.js';
import { initChannelPrices, invalidateChannelPrices } from '../../pricing/channel-prices.js';

// Inspect only the fields each subsystem consumes. Updating a role card, for
// example, must not re-issue a PRAGMA or invalidate the sessions stats cache.
function applyStorage(before, after, { store, sessions }) {
  const a = before.store || {};
  const b = after.store || {};
  if (a.maxMessagesPerChat !== b.maxMessagesPerChat) store.setMaxPerChat(b.maxMessagesPerChat ?? 0);
  if (a.sqliteSynchronous !== b.sqliteSynchronous) store.setSynchronous(b.sqliteSynchronous);
  if (a.sessionPersistMs !== b.sessionPersistMs) sessions.setPersistIntervalMs(b.sessionPersistMs);
  if (a.sessionCompressAfterDays !== b.sessionCompressAfterDays || a.sessionMaxTotalMb !== b.sessionMaxTotalMb) {
    sessions.setStoragePolicy({ compressAfterDays: b.sessionCompressAfterDays, maxTotalMb: b.sessionMaxTotalMb });
  }
}

function activeGroupModes(conversation) {
  return conversation.unifiedMode === false ? conversation.groupModes || {} : {};
}

export function threadModesChanged(before, after) {
  const a = before.conversation || {};
  const b = after.conversation || {};
  return a.mode !== b.mode || !equal(activeGroupModes(a), activeGroupModes(b));
}

function closeChangedThreads(before, after, { store, emit }) {
  if (!threadModesChanged(before, after)) return;
  let closed = false;
  for (const key of store.listChats()) {
    if (conversationConfigForChat(key, before).mode === conversationConfigForChat(key, after).mode) continue;
    if (store.closeConversationThread(key, 'mode-changed')) closed = true;
  }
  if (closed) emit('chat-update', '*');
}

const scheduledTasks = ['dailyMoments', 'lifeFeed', 'qzoneInteractions', 'groupDigest', 'adminBriefing'];

export function scheduleChanges(before, after) {
  const clockChanged = !equal(before.timeControl, after.timeControl);
  const ownerChanged = String(before.admin?.ownerUin || '') !== String(after.admin?.ownerUin || '');
  const tasks = scheduledTasks.filter(name => {
    // Changing only the writer cannot redraw the schedule or cancel a draft.
    const schedule = (cfg) => name === 'dailyMoments' ? { ...cfg[name], writer: undefined } : cfg[name];
    return clockChanged || !equal(schedule(before), schedule(after)) || (name === 'adminBriefing' && ownerChanged);
  });
  return { tasks, proactive: clockChanged || !equal(before.proactive, after.proactive) };
}

function reschedule(before, after, deps) {
  const { tasks, proactive } = scheduleChanges(before, after);
  if (proactive) {
    if (after.proactive?.enabled) deps.orchestrator.startProactiveLoop();
    else deps.orchestrator.stopProactiveLoop();
  }
  for (const name of tasks) deps[name].reconfigure();
}

export function identitySourcesChanged(a, b) {
  return ['allow', 'deny', 'blocklist'].some(key => !equal(a[key] || {}, b[key] || {}))
    || (a.allowAllWhenEmpty === true) !== (b.allowAllWhenEmpty === true);
}

export function createConfigRuntime(deps) {
  const {
    getConfig, updateConfig, configLog, log, mcpLog, store, sessions, orchestrator,
    mcpManager, pluginRegistry, syncIncidentPilot, syncIdentityPilot, syncSlangPilot
  } = deps;
  if (!configLog || !log || !mcpLog || !store || !sessions || !orchestrator || !mcpManager
    || !pluginRegistry || !syncIncidentPilot || !syncIdentityPilot || !syncSlangPilot
    || scheduledTasks.some(key => !deps[key])) {
    throw new Error('registerConfigRoutes 依赖不完整');
  }

  return async function applyRuntime(before, committed, { reload, mcpRequested, protectedWrite = false }) {
    let next = committed;
    const committedGeneration = getConfigGeneration();
    let generation = committedGeneration;
    const warnings = [];
    // Other endpoints can write while MCP or an index is starting, even though
    // the form, disk reload and model replacement routes share a write queue.
    const refresh = () => {
      if (generation !== getConfigGeneration()) {
        next = getConfig();
        generation = getConfigGeneration();
      }
    };
    const warn = (label, error) => {
      const text = label + '：' + String(error?.message ?? error);
      warnings.push(text);
      if (error instanceof Error) configLog(text, error);
      else configLog(text);
    };
    const reloadMcp = async () => {
      try { await mcpManager.reload(); }
      catch (error) {
        if (reload) warn('MCP 重载失败', error);
        else mcpLog('配置保存后重载失败:', error);
      }
    };

    // Finish mode transitions before the first await. A new chat arriving
    // during MCP startup already uses the new mode and must keep its thread.
    const policy = cfg => cfg.security?.allowPrivatePriceHosts === true;
    const newPolicy = cfg => policy(before) !== policy(cfg);
    const remoteChanged = cfg => reload || newPolicy(cfg) || before.api?.priceRemoteUrl !== cfg.api?.priceRemoteUrl;
    const channelsChanged = cfg => reload || newPolicy(cfg) || !equal(before.api?.channelPriceFeeds, cfg.api?.channelPriceFeeds);
    if (remoteChanged(next)) invalidatePriceFeed(next.api?.priceRemoteUrl ?? '', { allowPrivate: policy(next) });
    if (channelsChanged(next)) invalidateChannelPrices(next.api?.channelPriceFeeds || [], { allowPrivate: policy(next) });
    applyStorage(before, next, deps);
    closeChangedThreads(before, next, deps);
    reschedule(before, next, deps);
    if (!reload && mcpRequested) {
      await reloadMcp();
      refresh();
    }
    if (!equal(before.plugins, next.plugins)) {
      const failed = (error) => {
        if (reload) warn('插件重排失败', error);
        else log('[plugins] 重排失败：', error?.message ?? error);
      };
      // Plugin startup is deliberately nonblocking.
      try { Promise.resolve(pluginRegistry.reconfigure()).catch(failed); }
      catch (error) { failed(error); }
    }
    if (reload && !equal(before.mcp, next.mcp)) {
      await reloadMcp();
      refresh();
    }

    // Prices are already committed even if an unrelated index fails. Use the
    // latest generation on both exit paths, including after rollback.
    function finish(error) {
      refresh();
      if (remoteChanged(next) && !deps.isStopping?.()) {
        initPriceFeed(next.api?.priceRemoteUrl ?? '', { allowPrivate: policy(next) });
      }
      if (channelsChanged(next) && !deps.isStopping?.()) {
        initChannelPrices(next.api?.channelPriceFeeds || [], { allowPrivate: policy(next) });
      }
      return { config: next, warnings, error };
    }

    // A rejected form sync can only revert its own generation. Reload never
    // rewrites the operator's disk edits on a subsystem failure.
    function failedSync(key, label, error) {
      if (reload) {
        warn(label + '重排失败', error);
        return null;
      }
      const canRevert = !protectedWrite && getConfigGeneration() === committedGeneration;
      const config = canRevert
        ? updateConfig({ [key]: { ...(next[key] || {}), enabled: false } })
        : getConfig();
      const suffix = canRevert && config[key]?.enabled === false ? '，开关已恢复为关闭' : '';
      next = config;
      return finish(label + '启动失败' + suffix + '：' + String(error?.message ?? error));
    }

    if (!equal(before.incidentPilot, next.incidentPilot)) {
      try {
        syncIncidentPilot();
        for (const key of store.listChats()) orchestrator.enforceChatControl(key);
      } catch (error) {
        const failure = failedSync('incidentPilot', '异常处理实验', error);
        if (failure) return failure;
      }
    }
    const identityChanged = !equal(before.identityPilot, next.identityPilot);
    const reindex = identitySourcesChanged(before, next);
    if (identityChanged || (identityPilotEnabled(next) && (reindex || !equal(before.persona, next.persona)))) {
      try { await syncIdentityPilot({ reindex, reconfigure: true }); }
      catch (error) {
        const failure = failedSync('identityPilot', '统一身份库', error);
        if (failure) return failure;
      }
      refresh();
    }
    if (!equal(before.slangPilot, next.slangPilot)) {
      try { await syncSlangPilot(); }
      catch (error) {
        const failure = failedSync('slangPilot', '黑话语料库', error);
        if (failure) return failure;
      }
      refresh();
    }
    return finish();
  };
}
