import { deviceGuard } from '../config/device-guard.js';
import { getConfig, onTimeControlChange, updateConfig, readConfigSnapshot } from '../../core/config.js';
import { timeControlState } from '../../core/time-control.js';
import { initChannelPrices, maybeAutoProbeChannel } from '../../pricing/channel-prices.js';
import { vendorOfConfig } from '../../pricing/model-prices.js';
import { initPriceFeed } from '../../pricing/price-feed.js';

export function createConsoleMaintenance({ store, sessions, effects, memory, pilots, orchestrator, log }) {
  // Read the current pilot at execution time, including previously scheduled jobs.
  function retentionPruneTargets() {
    function maintainDatabase(name, database) {
      const result = database.maintain();
      if ((!result.checkpointSkipped && !result.checkpointed) || !result.optimized) {
        log(`[sqlite] ${name}维护未全部完成，WAL 截断=${result.checkpointSkipped ? '不适用' : result.checkpointed}，查询优化=${result.optimized}`);
      }
    }
    return [
      { name: '身份台账', run: () => pilots.identityPilot?.identityStore?.pruneLedgers() },
      { name: '关系台账', run: () => pilots.identityPilot?.pruneRelationshipHistory?.() },
      { name: '异常台账', run: () => pilots.incidentPilot?.pruneResolvedIncidents() },
      { name: '运行台账', run: () => store.pruneRuns() },
      { name: '发送台账', run: () => store.pruneOutbox() },
      { name: '会话留档', run: () => sessions.pruneSessions() },
      // 压缩放在清理之后：先按保留期/预算删掉该删的，剩下的旧留档再压成 .gz。
      // 每次最多压 100 个，避免每日任务占满事件循环；没压完的下一轮继续。
      { name: '留档压缩', run: () => sessions.compressSessions() },
      // WAL 截断/查询计划统计放在删除之后：先腾行，再回收文件，最后刷新统计。
      { name: 'SQLite 维护', run: () => {
        maintainDatabase('消息库', store);
        if (pilots.identityPilot?.identityStore?.maintain) maintainDatabase('身份库', pilots.identityPilot.identityStore);
      } },
      { name: '副作用账本', run: () => effects.prune() },
      { name: '人物记忆', run: () => memory.maybePrune(Date.now()) }
    ];
  }

  let timeControlTimer = null;
  function refreshTimeControl() {
    clearTimeout(timeControlTimer);
    if (getConfig().timeControl?.enabled !== true) {
      pilots.slangPilot?.resumeQueued();
      return;
    }
    orchestrator.enforceTimeControl();
    pilots.slangPilot?.resumeQueued();
    const now = Date.now();
    const keys = ['', ...store.listChats()];
    const changes = keys.map((key) =>
      timeControlState(getConfig().timeControl, key, now).nextChangeAt
    ).filter((at) => at > now);
    const delay = Math.min(60000, ...changes.map((at) => at - now));
    timeControlTimer = setTimeout(refreshTimeControl, Math.max(1, delay));
    timeControlTimer.unref?.();
  }
  const releaseTimeControl = onTimeControlChange(refreshTimeControl);
  function clearTimeControlTimer() { clearTimeout(timeControlTimer); }
  return { retentionPruneTargets, refreshTimeControl, releaseTimeControl, clearTimeControlTimer };
}

export function initializePrices(cfg, router, signal) {
  const policy = { signal, allowPrivate: cfg.security?.allowPrivatePriceHosts === true };
  // 远程价格表：启动即初始化（内部幂等；留空用默认地址，显式关闭则不请求）
  initPriceFeed(cfg.api?.priceRemoteUrl ?? '', policy);

  // 每渠道一份价目表：先吃磁盘缓存，缓存缺失/过旧的按需后台刷新（同样幂等、不阻塞启动）
  initChannelPrices(cfg.api?.channelPriceFeeds || [], policy);
  // 零配置路径：填了渠道地址但没配过价目表时，后台自己探一次（成功自动采用，失败静默）
  // 测试集用 QQ_AGENT_SKIP_NETWORK_PROBES=1 关掉这类"顺手探测"：几百个测试文件并行时
  // 每个 createApp 都去打默认渠道地址，会拖慢/拖住无外网的 CI 与部署机。
  if (process.env.QQ_AGENT_SKIP_NETWORK_PROBES !== '1') {
    const guard = deviceGuard(router, {});
    let token;
    try { token = guard.revisions.issue(readConfigSnapshot()); } catch { return; }
    const current = () => {
      if (guard.stopping() || signal.aborted) return false;
      try { return guard.revisions.matches(token, readConfigSnapshot()); } catch { return false; }
    };
    maybeAutoProbeChannel({
      baseUrl: cfg.api?.baseUrl || '',
      vendor: vendorOfConfig(cfg) || '',
      feedsConfig: cfg.api?.channelPriceFeeds || [],
      options: { getConfig, updateConfig, current, signal, serialize: guard.serialize }
    }).catch(() => { /* 内部已吞，这里是第二道保险 */ });
  }
}
