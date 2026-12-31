import { startMediaWorkspace, stopMediaWorkspace } from '../../core/media-workspace.js';
import fs from 'node:fs';
import { DATA_DIR, getConfig, identityPilotEnabled, incidentPilotEnabled, slangPilotEnabled } from '../../core/config.js';
import { closeOpenHistoryExclusions, readHistoryExclusions } from '../../core/history-exclusions.js';
import { isContainerRuntime } from '../../core/runtime.js';
import { drainApplication } from '../shutdown.js';
import { openMediaIntake } from '../../core/media-lifecycle.js';
import { startProTurboRuntime, stopProTurboRuntime } from '../../maibot/console-routes.js';
import { incidentDatabasePath } from '../../pilots/incident-pilot.js';
import { warmMarketIndex } from '../../skills/market.js';
import { setActiveQzoneManager } from '../../social/social-tools.js';
import { setActiveSocialTopology } from '../../social/social-topology.js';

// Promise identity, first-start order and shutdown barriers are per application.
export function createConsoleLifecycle({
  instanceLock, log, shutdownGraceMs, services, features, pilots, protocol, events, asr,
  maintenance, databaseMonitor, intake, http, pluginState, store, memory, sessions, effects
}) {
  const { onebot, sender, pluginRegistry, mcpManager, livingMemory, indexRevokedRules, freshnessTimer } = services;
  const { dailyMoments, qzoneInteractions, socialTopology, groupGame, groupDigest, adminBriefing,
    lifeFeed, orchestrator, styleDistiller } = features;
  const { autoUpdate, syncIncidentPilot, syncIdentityPilot, syncSlangPilot, stopPilots } = pilots;
  const { refreshTimeControl, releaseTimeControl, clearTimeControlTimer } = maintenance;
  const { startDatabaseMonitor, stopDatabaseMonitor } = databaseMonitor;
  const { sseClients, sseHeartbeat } = events;
  const { stopAsrInstall } = asr;
  const { deferredIngestTasks, ingress, resumeIngress, stopIngress, abortIngress, isStopping } = intake;
  const { server, httpTasks, setBoundServerHost, warmPluginIndexForRevocation,
    startPluginIndexRefresh, stopPluginIndexRefresh } = http;

  async function listenOn(port) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, getConfig().server?.host || '127.0.0.1', () => {
        server.off('error', reject);
        setBoundServerHost(String(getConfig().server?.host || '127.0.0.1'));
        resolve(port);
      });
    });
  }

  let startup, stopping, workspaceReady;
  function start() {
    if (stopping) return Promise.resolve(null);
    if (!startup) startup = startOnce();
    return startup;
  }

  async function startOnce() {
    openMediaIntake();
    // Validate before opening the console/OneBot. A failed exclusion read must
    // never silently reconnect and pull the deleted history into storage.
    if (getConfig().runtime?.paused === true) readHistoryExclusions(DATA_DIR);
    else closeOpenHistoryExclusions(DATA_DIR);
    const serverCfg = getConfig().server;
    if (!['127.0.0.1', 'localhost', '::1'].includes(serverCfg.host) && !serverCfg.token) {
      throw new Error('控制台绑定到非回环地址时必须设置 server.token（控制台令牌），否则远程访问无法鉴权');
    }
    workspaceReady = startMediaWorkspace(DATA_DIR);
    await workspaceReady;
    if (isStopping()) return null;
    // 先把 HTTP 服务拉起来，让窗口/浏览器立刻能加载页面（loading 壳）
    const basePort = Number(getConfig().server?.port) || 3210;
    let port = null;
    let lastError = null;
    for (let p = basePort; p < basePort + (serverCfg.strictPort === false ? 10 : 1); p++) {
      try {
        port = await listenOn(p);
        if (isStopping()) {
          server.close();
          return null;
        }
        break;
      } catch (error) {
        if (isStopping()) return null;
        lastError = error;
        if (error?.code !== 'EADDRINUSE') throw error;
      }
    }
    if (port == null) throw lastError ?? new Error('无法监听端口');
    // 抢到端口才说明是唯一在跑的本实例：此时上一条命留下的 planned 不可能还在执行。
    // 不等 15 分钟 TTL，否则重启落在发送窗口内会让日报/游戏播报被当成 in-flight 跳过当天。
    // 这些都是一次性清扫：瞬时 SQLITE_BUSY/磁盘抖动只应推迟清扫，不能阻止服务启动。
    try {
      effects.markStalePlanned({ olderThanMs: 0, minAgeMs: 0 });
      effects.prune();
      // 上一条命在发送途中退出：sending 行收口成 unknown，进入人工核对清单。
      const staleSending = store.markStaleSendingUnknown();
      if (staleSending) log(`[outbox] ${staleSending} 条上次进程遗留的 sending 已标记为 unknown`);
      const staleLeases = store.failLeasedRunsAtStartup();
      if (staleLeases) log(`[runs] ${staleLeases} 条上次进程遗留的 leased run 已收口`);
      // 上一次进程如果在富化途中退出，deferred 消息会留在库里：按占位符放行，
      // 让恢复循环把它们当普通未读处理，别让它们永远不可见（Issue #85）。
      resumeIngress();
      const staleDeferred = store.releaseStaleDeferred();
      if (staleDeferred.length) {
        log(`[ingest] 启动释放 ${staleDeferred.length} 个会话里未完成富化的消息（按占位符处理）`);
      }
    } catch (error) {
      log('[start] 启动清扫失败（不影响启动，恢复循环会继续重试）：', error?.message ?? error);
    }

    livingMemory?.startFactRepair?.();
    await onebot.connect();
    if (isStopping()) return null;
    if (
      incidentPilotEnabled()
      || fs.existsSync(incidentDatabasePath(DATA_DIR))
    ) {
      try {
        syncIncidentPilot();
      } catch (error) {
        log(`[incident-pilot] 启动失败，聊天主流程继续：${error?.message ?? error}`);
      }
    }
    if (identityPilotEnabled()) {
      try {
        await syncIdentityPilot();
      } catch (error) {
        log(`[identity-pilot] 启动失败，聊天主流程继续：${error?.message ?? error}`);
      }
    }
    if (isStopping()) return null;
    if (slangPilotEnabled()) {
      try {
        await syncSlangPilot();
      } catch (error) {
        log(`[slang-pilot] 启动失败，聊天主流程继续：${error?.message ?? error}`);
      }
    }
    if (isStopping()) return null;
    refreshTimeControl();
    orchestrator.startRecoveryLoop();
    orchestrator.startReminderLoop();
    if (getConfig().dailyMoments?.enabled) dailyMoments.start();
    if (getConfig().lifeFeed?.enabled) lifeFeed.start();
    if (getConfig().qzoneInteractions?.enabled) qzoneInteractions.start();
    socialTopology.fetchCabinAtmosphere().catch(() => {});
    if (getConfig().groupDigest?.enabled) groupDigest.start();
    if (getConfig().adminBriefing?.enabled) adminBriefing.start();
    styleDistiller.start();
    startProTurboRuntime(getConfig);
    groupGame.startLoop();   // 内部按配置判断是否推进；重启后从磁盘恢复进行中的局
    if (getConfig().proactive?.enabled) orchestrator.startProactiveLoop();
    orchestrator.startScheduledWakeTicker();
    // 插件宿主：起插件子进程（隔离不可用时按配置**拒绝加载**，理由写进日志与巡检）。
    // 放在最后、且失败只记日志：插件是第三方扩展，它起不来不该影响控制台与机器人本体。
    // 先取一次索引（只为撤回名单）：加载前拿到，才能保证"重启后没人打开插件页也挡得住"。
    try {
      if (getConfig().plugins?.enabled === true) {
        const warmed = await warmPluginIndexForRevocation();
        if (warmed !== 'ok') log(`[plugins] 启动时未能读取索引（${warmed}），先按本地配置加载，稍后自动重试`);
      }
    } catch (error) {
      log('[plugins] 启动时读取索引失败（继续按本地配置加载）：', error?.message ?? error);
    }
    try {
      if (isStopping()) return null;
      const rulesBeforeStart = [...indexRevokedRules()].sort().join('\n');
      await pluginRegistry.start();
      if (isStopping()) return null;
      pluginState.pluginsStarted = true;
      // 暖加载可能恰好在 start 期间完成（pluginsStarted 还是 false，那次没有触发重排）：
      // 启动完成后再比一次，名单变了就按新名单重排
      const rulesAfterStart = [...indexRevokedRules()].sort().join('\n');
      if (rulesAfterStart !== rulesBeforeStart) {
        await pluginRegistry.reconfigure().catch(() => {});
      }
    } catch (error) {
      log('[plugins] 插件宿主启动失败：', error);
    }
    if (isStopping()) return null;
    startPluginIndexRefresh();
    // 技能市场索引预热（不阻塞启动）：GitHub raw 偶发 20 秒超时，第一次打开市场不该替它买单。
    // 测试集会设 QQ_AGENT_SKIP_INDEX_WARM=1，避免每个 createApp().start() 都打外网。
    if (process.env.QQ_AGENT_SKIP_INDEX_WARM !== '1') void warmMarketIndex().catch(() => {});
    if (isContainerRuntime()) {
      log('[auto-update] 容器模式：应用与协议端都由镜像管理，跳过自动更新通知器与协议端定时器');
    } else {
      autoUpdate.start();
      protocol.scheduleFirstCheck();
    }
    startDatabaseMonitor();
    log(`控制台已就绪：http://${serverCfg.host}:${port} (${getConfig().runtime.mode})`);
    log(`OneBot: ws=${getConfig().onebot?.wsUrl} http=${getConfig().onebot?.httpUrl}`);
    log(`模型: ${getConfig().api.model || '（未设置，请在设置里选择）'} @ ${getConfig().api.baseUrl}`);
    return port;
  }

  function stopProducers(run) {
    pluginState.pluginsStarted = false;
    http.stopVoicePreviews?.();
    clearTimeControlTimer();
    clearInterval(freshnessTimer);
    clearInterval(sseHeartbeat);
    protocol.stopChecks();
    setActiveSocialTopology(null);
    setActiveQzoneManager(null);
    return [
      run('asr', stopAsrInstall), run('index', stopPluginIndexRefresh),
      run('time', releaseTimeControl), run('monitor', stopDatabaseMonitor),
      run('daily', () => dailyMoments.stop()), run('life', () => lifeFeed.stop()),
      run('qzone', () => qzoneInteractions.stop()), run('game', () => groupGame.stopLoop()),
      run('digest', () => groupDigest.stop()), run('briefing', () => adminBriefing.stop()),
      run('style', () => styleDistiller.stop()), run('turbo', stopProTurboRuntime)
    ];
  }

  function stop() {
    if (stopping) return stopping;
    const { promise, resolve, reject } = Promise.withResolvers();
    stopping = promise;
    drainApplication({
      graceMs: shutdownGraceMs, log, stopIngress, abortIngress, onebot, orchestrator, stopProducers,
      dailyMoments, lifeFeed, qzoneInteractions, groupGame, groupDigest, adminBriefing,
      styleDistiller, autoUpdate, pluginRegistry, mcpManager, livingMemory, sender,
      collectionTasks: intake.collectionTasks, expireCollections: intake.expireCollections,
      ingress, deferredIngestTasks, httpTasks, startup, stopPilots, server, sseClients, memory, sessions, store
    }).finally(async () => {
      try {
        if (workspaceReady) {
          await workspaceReady;
          await stopMediaWorkspace();
        }
      } finally {
        instanceLock?.release();
        instanceLock = null;
      }
    }).then(resolve, reject);
    return stopping;
  }
  return { start, stop };
}
