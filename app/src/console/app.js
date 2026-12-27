import { startMediaWorkspace, stopMediaWorkspace } from '../core/media-workspace.js';
import fs from 'node:fs';
import path from 'node:path';
import { createAdminServices } from '../admin/bootstrap.js';
import { AutoUpdateManager } from '../auto-update.js';
import { chatAllowed } from '../core/access.js';
import {
  DATA_DIR, ROOT, adminOwnerUin, getConfig, getConfigConflict, identityPilotEnabled, incidentPilotEnabled,
  onTimeControlChange, slangPilotEnabled, updateConfig
} from '../core/config.js';
import { EffectLedger } from '../core/effects.js';
import { closeOpenHistoryExclusions, readHistoryExclusions } from '../core/history-exclusions.js';
import { acquireInstanceLock } from '../core/instance-lock.js';
import { idList } from '../core/list.js';
import { createLogger } from '../core/logger.js';
import { readOwnerUin } from '../core/notify-owner.js';
import { Orchestrator } from '../core/orchestrator.js';
import { personaStateSnapshot } from '../core/persona-state.js';
import { currentProviders } from '../core/providers.js';
import { ReminderStore } from '../core/reminders.js';
import { isContainerRuntime } from '../core/runtime.js';
import { SessionRegistry } from '../core/sessions.js';
import { baselineAlignDecision, createSnowlumaUpdater } from '../core/snowluma-update.js';
import { ChatStore } from '../core/store.js';
import { timeControlState } from '../core/time-control.js';
import { drainApplication } from './shutdown.js';
import { openMediaIntake } from '../core/media-lifecycle.js';
import { createEventBus } from '../core/util.js';
import { AdminBriefingManager } from '../features/admin-briefing.js';
import { DailyMomentsManager } from '../features/daily-moments.js';
import { GroupDigestManager } from '../features/group-digest.js';
import { GroupGameManager } from '../features/group-game.js';
import { LifeFeedManager } from '../features/life-feed.js';
import { QzoneInteractionManager } from '../features/qzone-interactions.js';
import {
  computeSafePrivateAllowPatch, formatZeroTwoFriendRequestNotice, lookupApplicantContext
} from '../identity/friend-request-ux.js';
import { IdentityPilotManager, inactiveIdentityPilotStatus } from '../identity/identity-pilot.js';
import { LivingMemoryRuntime } from '../living-memory/runtime.js';
import { addUsage, chatCompletion, chatCompletionWithRetry, emptyUsage } from '../llm/llm.js';
import { scanModelsVision } from '../llm/vision-scan.js';
import {
  bindProTurboRuntime, registerMaibotRoutes, startProTurboRuntime, stopProTurboRuntime
} from '../maibot/console-routes.js';
import { MaiBotHeartFlow } from '../maibot/heartflow.js';
import { MaiBotLearnerManager } from '../maibot/learners.js';
import { McpManager } from '../mcp/manager.js';
import { MemoryHub } from '../memory/memory-hub.js';
import { registerHubRoutes } from './routes/memory-hub.js';
import { MemoryStore } from '../memory/memory.js';
import { OneBotClient } from '../onebot/onebot.js';
import { SendQueue } from '../onebot/sender.js';
import { StickerManager } from '../onebot/sticker-manager.js';
import { resolvePersona } from '../personas.js';
import {
  IncidentPilotManager, inactiveIncidentPilotStatus, incidentDatabasePath
} from '../pilots/incident-pilot.js';
import { SlangPilotManager, inactiveSlangPilotStatus } from '../pilots/slang-pilot.js';
import { createIndexRevokedCache } from '../plugins/install.js';
import { PluginRegistry } from '../plugins/registry.js';
import { initChannelPrices, maybeAutoProbeChannel } from '../pricing/channel-prices.js';
import { vendorOfBaseUrl, vendorOfConfig } from '../pricing/model-prices.js';
import { initPriceFeed } from '../pricing/price-feed.js';
import { warmMarketIndex } from '../skills/market.js';
import { setActiveQzoneManager } from '../social/social-tools.js';
import { SocialTopologyEngine, setActiveSocialTopology } from '../social/social-topology.js';
import { createAsrInstaller } from './asr-installer.js';
import { AssetObserver } from './asset-observer.js';
import { createConsoleHttp } from './http-server.js';
import { createIngress } from './ingress.js';
import { createPluginIndexLoader } from './plugin-index-loader.js';
import { registerAssetRoutes } from './routes/assets.js';
import { registerAutoUpdateRoutes } from './routes/auto-update.js';
import { registerBackupRoutes } from './routes/backup.js';
import { registerChatRoutes } from './routes/chats.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerKnowledgeRoutes } from './routes/knowledge.js';
import { registerLifeFeedRoutes } from './routes/life-feed.js';
import { registerLivingMemoryRoutes } from './routes/living-memory.js';
import { registerManagerRoutes } from './routes/managers.js';
import { registerMcpRoutes } from './routes/mcp.js';
import { registerMediaSettingsRoutes } from './routes/media-settings.js';
import { registerMemeRoutes } from './routes/memes.js';
import { registerMemoryRoutes } from './routes/memory.js';
import { registerOnebotRoutes } from './routes/onebot.js';
import { registerPersonaRoutes } from './routes/persona.js';
import { registerPilotActions } from './routes/pilot-actions.js';
import { registerPluginRoutes } from './routes/plugins.js';
import { registerPriceRoutes } from './routes/prices.js';
import { registerProviderRoutes } from './routes/providers.js';
import { registerSearchRoutes } from './routes/search.js';
import { registerSkillRoutes } from './routes/skills.js';
import { registerRuntimeDiagnostics } from './runtime-diagnostics.js';
import { createDatabaseMonitor } from './database-monitor.js';
import { registerStatusRoutes } from './routes/status.js';
import { modelPricesPayload, registerSystemRoutes } from './routes/system.js';
import { createSseSender } from './sse.js';
import { PKG, UI_DIR } from './static-assets.js';
import { buildSessionMetrics, buildSessionView, buildUsageBreakdown, buildUsageStats } from './usage-report.js';

export { sessionsDirSignature, usageCacheSignature } from './usage-report.js';

// Linux 服务总装：OneBot 事件接入 → 存储 → 编排器；HTTP API + SSE 给 UI。

// 平台能力门控的元数据（键→标签/工具/默认取向/配额默认）：控制台不手抄第二份，防漂移
// 全局 fetch（undici）默认连接建立超时只有 10 秒，openrouter.ai 这类海外端点
// 握手慢时会直接报 "Connect Timeout Error ... timeout: 10000ms"（注意这不是
// 请求超时——那是 llm.js 里 180 秒的 AbortSignal）。这里放宽到 30 秒。
// 动态导入 + 容错：undici 初始化失败时退回默认连接超时，不阻塞服务启动。
try {
  const { Agent, setGlobalDispatcher } = await import('undici');
  setGlobalDispatcher(new Agent({ connect: { timeout: 30_000 } }));
} catch (error) {
  console.warn('[net] 全局连接超时设置失败（使用 undici 默认值 10s）:', error?.message ?? error);
}

// 默认日志走结构化 logger（scope=console）：QQ_AGENT_LOG_FORMAT=json 对控制台日志也生效；
// 测试/嵌入方传自己的 log 函数时保持原样。
const consoleLogger = createLogger('console');
const defaultConsoleLog = (...args) => consoleLogger.info(...args);

/**
 * 组合根。单实例锁在**构造存储之前**获取：旧实现放到 start()，第二个进程在被拒绝前
 * 已经打开 SQLite、做过迁移/清理、重写过会话索引（2026-10-31 复核 P1）。
 * 同进程可重入（测试会创建多个 app 对象），跨进程严格互斥。
 */
export function createApp(options = {}) {
  const lock = getConfig().server?.singleInstanceLock === false
    ? null
    : acquireInstanceLock(DATA_DIR, { log: options.log ?? defaultConsoleLog });
  try {
    return buildApp(options, lock);
  } catch (error) {
    lock?.release();
    throw error;
  }
}

function buildApp({
  log = defaultConsoleLog,
  autoUpdateOptions = {},
  shutdownGraceMs = 6000,
  asrInstaller = null,
  // 事件流的两个阈值只在测试里改（见 test/sse-stream.test.mjs）：默认值就是生产口径
  sseBacklogLimit = 1 << 20,
  sseHeartbeatMs = 20_000
} = {}, instanceLock = null) {
  const cfg = getConfig();
  // 过宽的可信代理网段等于让同网段任意主机自选限流键；启动时明确告警一次。
  for (const rule of Array.isArray(cfg.server?.trustedProxies) ? cfg.server.trustedProxies : []) {
    const bits = Number(String(rule).split('/')[1]);
    if (String(rule).includes('/') && (!Number.isFinite(bits) || bits <= 8)) {
      log(`[console] server.trustedProxies 含过宽网段 ${rule}：同网段主机可伪造 X-Forwarded-For，建议只填反代自身地址`);
    }
  }
  const { startDatabaseMonitor, stopDatabaseMonitor } = createDatabaseMonitor(DATA_DIR);
  const bus = createEventBus();
  const sseClients = new Set();

  // SSE 背压与半开连接处理在 ./sse.js（含积压丢弃与写失败时关闭 socket）。
  const sseSend = createSseSender({ clients: sseClients, log, backlogLimit: sseBacklogLimit });
  const sseHeartbeat = setInterval(() => {
    // 遍历副本：sseSend 会顺手把坏客户端从集合里摘掉
    for (const res of [...sseClients]) sseSend(res, ': ping\n\n');
  }, sseHeartbeatMs);
  sseHeartbeat.unref?.();

  const emit = (type, payload) => {
    bus.emit(type, payload);
    if (!sseClients.size) return;
    let line = null;
    const sessionId = type === 'session-update'
      ? (typeof payload === 'string' ? payload : payload?.sessionId)
      : '';
    if (type === 'session-update' && sessionId) {
      try {
        // peek：只序列化、不修改，不需要 get() 那份全量 structuredClone
        // （运行中的会话每次更新都广播，克隆大会话会拖慢事件投递）
        const s = sessions?.peek(sessionId);
        if (s) {
          const view = buildSessionView(s, store);
          line = `event: ${type}\ndata: ${JSON.stringify({
            sessionId: s.id,
            chatKey: s.chatKey,
            startedAt: s.startedAt,
            status: s.status,
            waitUntil: s.waitUntil ?? null,
            activity: s.activity ?? '',
            webSearchCount: s.webSearchCount ?? 0,
            rounds: s.rounds ?? 0,
            // 人设标记要随 SSE 一起推：session-start 早于 systemPrompt 赋值，
            // 不带的话新会话的卡片要等下一次 HTTP 轮询（默认 4 秒）才补上。
            persona: view.persona || '',
            usage: s.usage ?? null,
            trigger: s.triggerSummary ?? '',
            triggerSummary: s.triggerSummary ?? '',
            triggerKind: s.triggerKind ?? '',
            triggerReason: s.triggerReason ?? s.contextReason ?? '',
            messages: s.messages ?? [],
            conversationMode: s.conversationMode ?? 'legacy',
            threadId: s.threadId ?? null,
            threadState: view.threadState ?? null,
            lifecycle: view.lifecycle,
            promptLayout: s.promptLayout ?? '',
            lifecycleContinuation: s.lifecycleContinuation === true,
            callUsage: s.callUsage ?? [],
            sessionMetrics: buildSessionMetrics(s),
            // sent/finishReason/error/endedAt 必须随 SSE 推下去：
            // 曾经载荷里没有它们，"已发送到 QQ"徽标只能等 HTTP 轮询带回来；
            // 而会话一结束轮询就不再拉详情（只刷 running/waiting），
            // 用户只能手动刷新才看得到最终发言 —— 这就是"详情更新不及时"。
            sent: s.sent ?? [],
            finishReason: s.finishReason ?? null,
            error: s.error ?? null,
            endedAt: s.endedAt ?? null
          })}\n\n`;
        }
      } catch { /* 失败就退回原 payload */ }
    }
    if (!line) line = `event: ${type}\ndata: ${JSON.stringify(payload ?? {})}\n\n`;
    for (const res of [...sseClients]) sseSend(res, line);
  };

  // ── 组件 ──
  const {
    asrInstall, asrInstallSnapshot, managedAsrExists, removeLocalAsrFiles, startAsrInstall,
    stopAsrInstall
  } = createAsrInstaller({
    emit, asrInstaller
  });

  const visionScan = { running: false };   // 模型图片输入能力扫描的运行状态
  const store = new ChatStore(cfg.store?.maxMessagesPerChat ?? 0, {
    synchronous: cfg.store?.sqliteSynchronous   // FULL（默认）/ NORMAL，Issue #45
  });   // 0 = 不限
  // 出站副作用账本：日报/提醒/游戏终局等"一次性动作"的幂等键与未知结果（docs/EFFECT-LEDGER.md）。
  // 与 store 同一个 sqlite 库，构造时会把上一条命留下的 planned 转成 unknown（不自动重试）。
  // 清扫放到 start() 成功监听之后（构造期清扫会误伤另一个正在运行的进程：
  // 第二个实例没抢到端口时，也会把第一个实例在途的 planned 标成 unknown）。
  const effects = new EffectLedger(store.db, { sweep: false });
  const memory = new MemoryStore();
  const sessions = new SessionRegistry(cfg.store?.keepSessionFiles ?? 0, {
    persistIntervalMs: cfg.store?.sessionPersistMs,
    compressAfterDays: cfg.store?.sessionCompressAfterDays,
    maxTotalMb: cfg.store?.sessionMaxTotalMb
  });   // 0 = 不限
  let incidentPilot = null;
  let incidentPilotError = '';
  let autoUpdate = null;
  // 协议端（SnowLuma）更新器：控制台一键更新 + 可选的自动更新都用它。
  // compose 目录/容器名来自环境（QQ_AGENT_SNOWLUMA_DIR / QQ_AGENT_SNOWLUMA_CONTAINER），
  // 与 deploy-all.sh 落盘的布局一致；目录不存在时所有接口都如实返回"没装协议端"。
  const snowlumaDir = String(process.env.QQ_AGENT_SNOWLUMA_DIR || path.join(path.dirname(DATA_DIR), 'snowluma'));
  let snowlumaUpdater = createSnowlumaUpdater({
    composeDir: snowlumaDir,
    container: String(process.env.QQ_AGENT_SNOWLUMA_CONTAINER || 'qq-agent-snowluma'),
    webuiPort: Number(process.env.QQ_AGENT_WEBUI_PORT) || 5099,
    log: (line) => log(line)
  });
  const moduleLog = (source) => (...args) => {
    log(...args);
    // 只有调用方显式传了 Error 实例才进异常面板。此前对纯文本日志合成 Error 并记成
    // severity:'error' —— "已排程/报名/满员/跳过"这类信息性日志全部变成管理员告警，
    // 群日报/群游戏一开就是持续告警风暴（2026-10-07 复审 P2）。各模块记录真实异常时
    // 必须把 catch 到的 Error 传进来，别只拼 message。
    const supplied = args.find((value) => value instanceof Error);
    if (!supplied) return;
    incidentPilot?.capture(supplied, {
      source,
      category: 'module',
      severity: 'error'
    });
  };
  // 长期语义记忆是独立的实验模块：即使服务端未部署/未配置令牌，也只降级它自己，绝不影响聊天主链路。
  const livingMemory = new LivingMemoryRuntime({
    getConfig,
    dataDir: DATA_DIR,
    log: moduleLog('living-memory'),
    emit,
    // 提炼调用不在会话回合里，必须单独计入今日用量；否则这笔钱在控制台完全看不见。
    recordUsage: (response, model = '') => {
      try {
        const usage = emptyUsage();
        addUsage(usage, response?.usage);
        usage.calls = 1;
        const vendor = response?.originBaseUrl
          ? vendorOfBaseUrl(getConfig(), response.originBaseUrl) : '';
        sessions.recordExternalUsage(usage, { model: model || response?.model || '', vendor, feature: 'living-memory' });
      } catch { /* 记账失败不影响主流程 */ }
    }
  });
  const onebot = new OneBotClient({
    wsUrl: cfg.onebot?.wsUrl,
    httpUrl: cfg.onebot?.httpUrl,
    accessToken: cfg.onebot?.accessToken,
    httpToken: cfg.onebot?.httpAccessToken || cfg.onebot?.accessToken,
    heartbeat: cfg.onebot?.wsHeartbeat,
    onEvent: (event) => handleOneBotEvent(event).catch((error) => {
      incidentPilot?.capture(error, {
        source: 'onebot-ingress',
        category: 'ingress',
        severity: 'error',
        chatKey: event?.group_id
          ? `group:${event.group_id}`
          : event?.user_id
            ? `private:${event.user_id}`
            : '',
        details: {
          postType: event?.post_type || '',
          messageType: event?.message_type || '',
          noticeType: event?.notice_type || ''
        }
      });
      log('[ingest] 处理事件出错:', error?.message ?? error);
    })
  });
  const stickers = new StickerManager(onebot);
  const sender = new SendQueue({
    onebot, store,
    onSent: ({ chatKey, text }) => log(`[发送 -> ${chatKey}] ${String(text).slice(0, 60)}`),
    onIncident: (error, context) => incidentPilot?.capture(error, context)
  });
  let identityPilot = null;
  let identityPilotError = '';
  // 定时提醒：落盘持久化（重启不丢），到点由编排器走主动唤醒让模型说出来
  const reminders = new ReminderStore();
  // 周期提醒的启动对账：错过多次只补最近一次（12h 窗内留作晚触发，超窗跳到下一期）
  {
    const touched = reminders.reconcileRecurring();
    if (touched.length) {
      log(`[reminder] 周期提醒启动对账：${touched.length} 条超窗未补，已跳到下一期`
        + `（${touched.slice(0, 3).map((t) => `${t.id}@${new Date(t.skippedFrom).toLocaleString('zh-CN')}`).join('、')}）`);
    }
  }
  /**
   * 索引里被撤回的条目（`id@版本`）：注册表据此拒载 —— 集中下架，不用每台机器改配置。
   * 缓存语义（"拉取失败时沿用旧名单，失败不许清空"）在 createIndexRevokedCache 里，那里有用例钉着。
   */
  const indexRevokedCache = createIndexRevokedCache({ file: path.join(DATA_DIR, 'plugin-index-revoked.json') });
  // 插件宿主是否已经起过。索引加载晚于 start（启动时那 5 秒竞速输了，但请求还在后台跑）
  // 时，拿到的新撤回名单要能触发一次重排 —— 否则被撤回的插件会一直跑到进程结束。
  let pluginsStarted = false;
  const indexRevokedRules = () => indexRevokedCache.rules();
  const pluginRegistry = new PluginRegistry({
    root: path.join(DATA_DIR, 'plugins'),   // 约定目录：数据目录不会被版本更新覆盖（见 docs/PLUGINS.md）
    dataDir: DATA_DIR,
    log: moduleLog('plugins'),
    getConfig,
    // 索引里标了 revoked 的插件一律拒载（索引改一次，所有机器下次读到就生效）
    getIndexRevoked: indexRevokedRules,
    // 插件声明 send 能力后，发言走机器人自己那条发送队列（禁言/限频/白名单/记账全在里面）
    getSender: () => sender,
    // 无令牌 + 无网络隔离时拒绝加载插件（loopback 免鉴权会被插件进程利用）
    getConsoleToken: () => String(getConfig().server?.token ?? '')
  });
  // OneBot 入站新鲜度告警：连接还在但 10 分钟没有任何事件/心跳（半开连接/上游卡死）——
  // 只在主进程里看着，一次发作只通知一次，恢复后复位。
  let freshnessTimer = null;
  {
    let staleNotified = false;
    freshnessTimer = setInterval(async () => {
      try {
        const last = Number(onebot.lastEventAt) || 0;
        if (!onebot.connected || !last) { staleNotified = false; return; }
        const staleMs = Date.now() - last;
        if (staleMs > 10 * 60_000 && !staleNotified) {
          staleNotified = true;
          const owner = readOwnerUin(getConfig());
          const text = `OneBot 连接显示在线，但已经 ${Math.round(staleMs / 60_000)} 分钟没有任何事件或心跳（可能是半开连接）。去服务器跑一次 src/ops.js health-check --confirm 看看。`;
          log(`[onebot-freshness] ${text}`);
          if (/^\d{5,15}$/.test(owner || '')) {
            await sender.sendTextBatch(`private:${owner}`, [text], {}).catch(() => {});
          }
        } else if (staleMs < 60_000) {
          staleNotified = false;
        }
      } catch { /* 告警自身失败不影响主流程 */ }
    }, 60_000);
    freshnessTimer.unref?.();
  }
  const mcpManager = new McpManager({ log: moduleLog('mcp') });
  if (getConfig().mcp?.enabled === true) {
    void mcpManager.start().catch((error) => moduleLog('mcp')('启动失败:', error));
  }
  // 管理员私聊能力：跨群发送/统一审批/只读状态。仅 owner 私聊可见，模型只能创建待确认动作。
  const adminServices = createAdminServices({
    dataDir: DATA_DIR, store, sender, onebot, effects, pluginRegistry,
    getIdentityPilot: () => identityPilot, getMcp: () => mcpManager, getConfig, log,
    getOrchestrator: () => orchestrator, getGroupGame: () => groupGame
  });
  // 生活层：宿主侧的觅食与候选队列。禁用时不建状态文件、不起定时器。
  const lifeFeed = new LifeFeedManager({
    dataDir: DATA_DIR,
    store,
    config: () => getConfig(),
    log: moduleLog('life-feed')
  });
  const orchestrator = new Orchestrator({
    store,
    memory,
    livingMemory,
    stickers,
    sender,
    sessions,
    onebot,
    reminders,
    effects,
    getGames: () => groupGame,
    getPlugins: () => pluginRegistry,
    getMcp: () => mcpManager,
    getLifeFeed: () => lifeFeed,
    emit,
    getIdentityPilot: () => identityPilot,
    getIncidentPilot: () => incidentPilot,
    getStyleDistiller: () => styleDistiller,
    getHeartFlow: () => heartFlow
  });
  const heartFlow = new MaiBotHeartFlow({
    dataDir: DATA_DIR,
    getConfig
  });
  bindProTurboRuntime(heartFlow);
  const styleDistiller = new MaiBotLearnerManager({
    dataDir: DATA_DIR,
    store,
    getConfig,
    chatAllowed,
    chatCompletion: chatCompletionWithRetry,
    log: moduleLog('maibot-learners')
  });
  const socialTopology = new SocialTopologyEngine({ dataDir: DATA_DIR, memory, onebot, scheduleWake: (ck, d, n, o) => orchestrator.scheduleInitiativeWake(ck, d, n, o), log: moduleLog('social-topology') });
  setActiveSocialTopology(socialTopology);
  memory.hub = new MemoryHub({
    dataDir: DATA_DIR, memory, livingMemory, store, socialTopology,
    getIdentity: () => identityPilot?.identityStore, getConfig
  });
  const dailyMoments = new DailyMomentsManager({
    store,
    memory,
    stickers,
    onebot,
    sessions,
    resolveChatName: (groupId) => orchestrator.getChatName(groupId),
    getLifeFeed: () => lifeFeed,
    setProactiveSuppressed: (suppressed) =>
      orchestrator.setProactiveSuppressed('daily-moments', suppressed),
    emit: (ev, payload) => { emit(ev, payload); if (ev === 'daily-moments-update') { socialTopology.fetchCabinAtmosphere().catch(() => {}); socialTopology.onDailyMomentsUpdate({ onebot }).catch(() => {}); } },
    log: moduleLog('daily-moments')
  });
  const qzoneInteractions = new QzoneInteractionManager({
    onebot,
    sessions,
    memory, socialTopology, scheduleWake: (ck, d, n, o) => orchestrator.scheduleInitiativeWake(ck, d, n, o),
    setProactiveSuppressed: (suppressed) =>
      orchestrator.setProactiveSuppressed('qzone-interactions', suppressed),
    emit,
    log: moduleLog('qzone-interactions')
  });
  setActiveQzoneManager(qzoneInteractions);
  // 群游戏：状态机主持（实验性、默认关、白名单制）；私聊发词受 allowPrivateInvite 门控
  const groupGame = new GroupGameManager({
    store,
    sender,
    effects,
    log: moduleLog('group-game'),
    wake: (chatKey, delayMs, note, opts) => orchestrator.scheduleInitiativeWake(chatKey, delayMs, note, opts)
  });
  // 群日报：每天定时把"昨天群里聊了啥"汇总发到配置的群（默认关、白名单制）
  const groupDigest = new GroupDigestManager({
    store,
    sender,
    effects,
    sessions,
    log: moduleLog('group-digest')
  });
  // 管理员早报：每天把过去 24 小时群里的见闻私聊给全局管理员（默认关）
  const adminBriefing = new AdminBriefingManager({
    store,
    sender,
    effects,
    sessions,
    log: moduleLog('admin-briefing')
  });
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

  /**
   * 四个台账的保留期清理入口，供 server.js 的每日调度调用（见 core/ledger-retention.js）。
   *
   * 为什么放在这里：identityStore 与 incidentPilot 是本模块的闭包变量，relationshipStore 只能经
   * identityPilot 原型上的 pruneRelationshipHistory 拿到，store 同理 —— 引用都只有 app 内部才有。
   * 各自按自己的配置读保留期（identity/relationship 走 pruneX() 的默认 90 天，incident 走
   * incidentPilot.retentionDays，runs 运行账本走 store.pruneRuns() 的默认 90 天），
   * 不在这里写死新默认值。
   * 返回的是**任务描述**而不是直接执行：真正的 try/catch 与日志由调度器逐项做，
   * 免得以后换了调度宿主还得把容错再抄一遍。
   *
   * ⚠️ 运行台账（runs）是 2026-10-09 审查补进来的：它原来只在 ChatStore 构造时清一次，
   * 连跑数月不重启 = 永不清理 —— 与另外三本台账当初踩的是同一个坑。
   * 会话留档（sessions）是 2026-10-10 审查补进来的：默认 keepFiles=0 时它连构造时的
   * 清理都没有，磁盘与内存 index 双向无界增长（pruneSessions 默认 90 天，与 runs 同口径）。
   */
  function retentionPruneTargets() {
    function maintainDatabase(name, database) {
      const result = database.maintain();
      if ((!result.checkpointSkipped && !result.checkpointed) || !result.optimized) {
        log(`[sqlite] ${name}维护未全部完成，WAL 截断=${result.checkpointSkipped ? '不适用' : result.checkpointed}，查询优化=${result.optimized}`);
      }
    }
    return [
      { name: '身份台账', run: () => identityPilot?.identityStore?.pruneLedgers() },
      { name: '关系台账', run: () => identityPilot?.pruneRelationshipHistory?.() },
      { name: '异常台账', run: () => incidentPilot?.pruneResolvedIncidents() },
      { name: '运行台账', run: () => store.pruneRuns() },
      { name: '发送台账', run: () => store.pruneOutbox() },
      { name: '会话留档', run: () => sessions.pruneSessions() },
      // 压缩放在清理之后：先按保留期/预算删掉该删的，剩下的旧留档再压成 .gz。
      // 每次最多压 100 个，避免每日任务占满事件循环；没压完的下一轮继续。
      { name: '留档压缩', run: () => sessions.compressSessions() },
      // WAL 截断/查询计划统计放在删除之后：先腾行，再回收文件，最后刷新统计。
      { name: 'SQLite 维护', run: () => {
        maintainDatabase('消息库', store);
        if (identityPilot?.identityStore?.maintain) maintainDatabase('身份库', identityPilot.identityStore);
      } },
      { name: '副作用账本', run: () => effects.prune() },
      { name: '人物记忆', run: () => memory.maybePrune(Date.now()) }
    ];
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
  autoUpdate = new AutoUpdateManager({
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
  let timeControlTimer = null;
  let snowlumaAutoTimer = null;
  let snowlumaAutoStopped = false;   // stop() 后不再重挂周期定时器（2026-10-09 审查）
  // 协议端自动更新：默认关（config.autoUpdate.snowluma.enabled）。打开后每 6 小时比一次镜像，
  // 落后于项目基线就自动更新 —— 更新只改 .env + compose pull/up，数据卷不动（登录态保留），
  // 失败会自动回滚到旧镜像。boot 后延迟 2 分钟再首检（别跟启动抢 IO）。
  const SNOWLUMA_AUTO_INTERVAL_MS = 6 * 3600_000;

  // 「随 Agent 版本对齐协议端」（2026-10-09，默认开）：协议端基线是**代码里的常量**，只随
  // Agent 新版本到达用户机器 —— 所以"更新 Agent 后主服务带新代码重启"是用户看到新基线的
  // 唯一时刻。在这一刻做一次对齐（复用 updater 全套：改 .env → pull → up → 等就绪 → 失败
  // 自动回滚），就实现了"我们发版动了协议端基线 → 用户更新 Agent 时顺带对齐；没动 → 什么都
  // 不动"。尊重两条既有语义：自定义镜像（autoUpdate.snowluma.image）永远优先；显式关掉
  // followBaseline 就不再自动动。失败只记日志 —— 绝不影响 Agent 更新自身的结果
  //（deploy.sh 早已完成、主服务已在跑新版本）。
  async function snowlumaBaselineAlign() {
    try {
      const cfgNow = getConfig();
      const override = String(cfgNow.autoUpdate?.snowluma?.image || '');
      const st = await snowlumaUpdater.status();
      const decision = baselineAlignDecision({
        installed: st.installed,
        outdated: st.outdated,
        override,
        followBaseline: cfgNow.autoUpdate?.snowluma?.followBaseline !== false,
        busy: st.busy
      });
      if (decision !== 'align') {
        // 常规态（已是最新/没装协议端）不刷日志；配置性或临时性跳过留一行便于排查
        if (decision !== 'skip:up-to-date' && decision !== 'skip:not-installed') {
          log(`[snowluma] 随版本对齐跳过（${decision}）`);
        }
        return;
      }
      log(`[snowluma] Agent 新版本带来的协议端基线变化：${st.currentVersion || st.currentImage} → ${st.targetVersion || st.targetImage}，开始对齐`);
      const res = await snowlumaUpdater.update({ to: override });
      if (res.ok) log(`[snowluma] 随版本对齐完成：${res.to}（等待就绪 ${Math.round((res.waitedMs || 0) / 1000)}s）`);
      else log(`[snowluma] 随版本对齐失败：${res.error}${res.rolledBack ? '（已自动回滚到旧镜像）' : ''}`);
    } catch (error) {
      log(`[snowluma] 随版本对齐异常：${error?.message ?? error}`);
    }
  }

  async function snowlumaAutoCheck({ first = false } = {}) {
    // 容器里没有宿主 docker 套接字，协议端由 compose 管：更新只能换镜像，不能在这里 exec。
    // 直接返回，连基线对齐也不做（那同样要重建协议端容器）。
    if (isContainerRuntime()) return;
    try {
      // 启动时先做一次"随版本对齐"（默认开，只在基线真的变化时动手）；它与下面的周期检查
      // 相互独立：周期检查的开关（默认关）不受影响。
      if (first) await snowlumaBaselineAlign();
      const cfgNow = getConfig();
      if (cfgNow.autoUpdate?.snowluma?.enabled !== true) return;
      const st = await snowlumaUpdater.status();
      if (!st.installed || !st.outdated || st.busy) return;
      log(`[snowluma] 自动更新协议端：${st.currentVersion || st.currentImage} → ${st.targetVersion || st.targetImage}`);
      const res = await snowlumaUpdater.update({ to: String(cfgNow.autoUpdate?.snowluma?.image || '') });
      if (res.ok) log(`[snowluma] 自动更新完成：${res.to}（等待就绪 ${Math.round((res.waitedMs || 0) / 1000)}s）`);
      else log(`[snowluma] 自动更新失败：${res.error}${res.rolledBack ? '（已自动回滚）' : ''}`);
    } catch (error) {
      log(`[snowluma] 自动更新异常：${error?.message ?? error}`);
    } finally {
      clearTimeout(snowlumaAutoTimer);
      // stop() 之后不再重挂（否则同进程重启/嵌入式用法会留下一个活定时器，6 小时后
      // 在已停止的应用里再发起一次协议端更新）；重挂的定时器同样 unref（2026-10-09 审查）。
      if (!snowlumaAutoStopped) {
        snowlumaAutoTimer = setTimeout(() => { snowlumaAutoCheck(); }, SNOWLUMA_AUTO_INTERVAL_MS);
        snowlumaAutoTimer.unref?.();
      }
    }
  }

  function refreshTimeControl() {
    clearTimeout(timeControlTimer);
    if (getConfig().timeControl?.enabled !== true) {
      slangPilot?.resumeQueued();
      return;
    }
    orchestrator.enforceTimeControl();
    slangPilot?.resumeQueued();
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

  // 远程价格表：启动即初始化（内部幂等；URL 为空则完全不动）
  initPriceFeed(cfg.api?.priceRemoteUrl || '');

  // 每渠道一份价目表：先吃磁盘缓存，缓存缺失/过旧的按需后台刷新（同样幂等、不阻塞启动）
  initChannelPrices(cfg.api?.channelPriceFeeds || []);
  // 零配置路径：填了渠道地址但没配过价目表时，后台自己探一次（成功自动采用，失败静默）
  // 测试集用 QQ_AGENT_SKIP_NETWORK_PROBES=1 关掉这类"顺手探测"：几百个测试文件并行时
  // 每个 createApp 都去打默认渠道地址，会拖慢/拖住无外网的 CI 与部署机。
  if (process.env.QQ_AGENT_SKIP_NETWORK_PROBES !== '1') {
    maybeAutoProbeChannel({
      baseUrl: cfg.api?.baseUrl || '',
      vendor: vendorOfConfig(cfg) || '',
      feedsConfig: cfg.api?.channelPriceFeeds || [],
      options: { getConfig, updateConfig }
    }).catch(() => { /* 内部已吞，这里是第二道保险 */ });
  }

  // 实例由开关动态创建或收回。事件处理时再读取当前实例。
  const {
    deferredIngestTasks, ingress, scheduleCatchUp, getReconnectStats, handleOneBotEvent, resumeIngress, stopIngress, abortIngress,
    isStopping
  } = createIngress({
    onebot, log, store, emit, adminServices, groupGame, getIdentityPilot: () => identityPilot,
    getSlangPilot: () => slangPilot, pluginRegistry, stickers, livingMemory, orchestrator, heartFlow,
    sendIdentityAdminText, sender
  });

  // OneBot 连接状态推送
  onebot.onStatus((status) => {
    emit('onebot-status', status);
    if (status.connected && onebot.selfId && !isStopping()) incidentPilot?.resumeNotifications();
    if (status.connected && onebot.selfId && !isStopping()) autoUpdate?.resumeNotifications();
    // 连上（含重连）就补一次：把重启/断线期间漏掉的消息捞回来
    scheduleCatchUp(status);
  });

  const {
    server, httpTasks, router, metrics, stableJson, json, readBody, setConsoleCookie, writeConsoleAccess,
    safeConfigWithAsrStatus, keyEndpointAllowed, storedKeyAllowedFor, sanitizeProvider, tokenFpOf,
    auditWrite, getBoundServerHost, setBoundServerHost
  } = createConsoleHttp({
    isStopping, getIncidentPilot: () => incidentPilot, log, managedAsrExists, sessions
  });
  registerSystemRoutes({
    router, json, onebot, sessions, store, pluginRegistry, mcpManager, metrics, readBody,
    setConsoleCookie, auditWrite, writeConsoleAccess, log, tokenFpOf, sseClients,
    getAutoUpdate: () => autoUpdate, snowlumaDir, getSnowlumaUpdater: () => snowlumaUpdater,
    visionScan, dailyMoments, qzoneInteractions, socialTopology, memory, emit, groupGame, groupDigest,
    adminBriefing, identityPilotStatus, slangPilotStatus, incidentPilotStatus
  });
  // 自动更新（status 一行式路由仍留在上面的状态聚合区）
  registerAutoUpdateRoutes(router, { json, readBody, auditWrite, getConfig, getAutoUpdate: () => autoUpdate, dataDir: DATA_DIR });

  registerChatRoutes(router, {
    json, readBody, emit, log, store, orchestrator, sender, onebot, updateConfig,
    groupDigest, adminBriefing,
    getIncidentPilot: () => incidentPilot, getSlangPilot: () => slangPilot
  });

  registerAssetRoutes(router, {
    json, readBody, emit, assetObserver, stickers,
    slangPilotStatus, identityPilotStatus, refreshIdentityAfterAssetMutation
  });
  const {
    pluginMirrorConfig, loadPluginIndex, warmPluginIndexForRevocation, startPluginIndexRefresh,
    stopPluginIndexRefresh, invalidateIndex
  } = createPluginIndexLoader({
    indexRevokedRules, indexRevokedCache, getPluginsStarted: () => pluginsStarted, pluginRegistry, log,
    moduleLog
  });
  // 知识库 / 梗库 / MCP 路由（按域拆到 routes/；注册位置保持原顺序）
  registerKnowledgeRoutes(router, { json, readBody, getConfig });
  registerMemeRoutes(router, { json, readBody });
  registerMcpRoutes(router, { json, mcpManager });
  registerPluginRoutes(router, {
    json, readBody, getConfig, updateConfig, auditWrite, log, dataDir: DATA_DIR,
    hostVersion: PKG.version, pluginRegistry,
    loadIndex: (options) => loadPluginIndex(options),
    invalidateIndex,
    mirrorConfig: pluginMirrorConfig, pluginLog: moduleLog('plugins')
  });

  // 技能路由（skills/market 必须先于 :id 注册，顺序由模块内部保证）
  registerSkillRoutes(router, { json, readBody, getConfig, updateConfig, auditWrite, emit });

  registerHubRoutes(router, { json, readBody, hub: memory.hub, auditWrite });
  registerMemoryRoutes(router, { json, readBody, getConfig, memory, orchestrator, emit });

  // 长期语义记忆（scope 归一化与路由都在模块内）
  registerLivingMemoryRoutes(router, { json, readBody, getConfig, livingMemory, emit, auditWrite });

  registerProviderRoutes(router, {
    json, readBody, getConfig, auditWrite,
    keyEndpointAllowed, storedKeyAllowedFor, sanitizeProvider,
    asrInstallSnapshot, removeLocalAsrFiles, startAsrInstall,
    getAsrRunning: () => asrInstall.running, log
  });

  router.add('POST', '/api/vision/scan', async (req, res) => {
    // 读体放在守卫**之前**：检查与置位之间有 await 时，两个并发请求会双双通过 409 守卫、
    // 把要花钱的模型探测跑两遍并交错覆盖结果（2026-10-03 全量审查）。顺序与 /api/memory-files/consolidate 一致。
    const body = await readBody(req);
    if (visionScan.running) return json(res, 409, { ok: false, error: '已有一次扫描正在进行' });
    const onlyProviderIds = Array.isArray(body?.providerIds) ? body.providerIds.map(String) : null, onlyModels = Array.isArray(body?.models) ? body.models.map(String) : null;
    visionScan.running = true;
    emit('vision-scan', { phase: 'start' });
    scanModelsVision({
      providers: currentProviders(),
      emit,
      onlyProviderIds, onlyModels,
      timeoutMs: 25000,
      limit: 3
    })
      .then(({ total }) => emit('vision-scan', { phase: 'done', total }))
      .catch((error) => emit('vision-scan', { phase: 'error', error: String(error?.message ?? error) }))
      .finally(() => { visionScan.running = false; });
    return json(res, 202, { ok: true, started: true });
  });
  registerMediaSettingsRoutes(router, { json, readBody, getConfig, keyEndpointAllowed });

  registerPriceRoutes(router, {
    json, readBody, getConfig, updateConfig, auditWrite, modelPricesPayload
  });

  registerOnebotRoutes(router, { json, getConfig, onebot });

  registerPersonaRoutes(router, {
    json, readBody, getConfig, updateConfig, keyEndpointAllowed, store, memory, orchestrator, styleDistiller, log
  });

  registerMaibotRoutes(router, {
    json, readBody, getConfig, keyEndpointAllowed, store, chatAllowed, resolvePersona,
    styleDistiller, heartFlow
  });

  registerSearchRoutes(router, { json, readBody, getConfig, updateConfig });

  router.add('POST', '/api/test/api', async (req, res) => {
    const startedAt = Date.now();
    try {
      const r = await chatCompletion({
        messages: [{ role: 'user', content: '请只回复两个字符：pong' }],
        tools: null,
        temperature: 0
      });
      const reply = typeof r.message.content === 'string' ? r.message.content.slice(0, 100) : '';
      return json(res, 200, { ok: true, model: r.model, reply, latencyMs: Date.now() - startedAt });
    } catch (error) {
      return json(res, 200, { ok: false, error: String(error?.message ?? error), latencyMs: Date.now() - startedAt });
    }
  });

  router.add('GET', '/api/humanize/state', async (req, res, params, url) => {
    const chatKey = String(url?.searchParams?.get('chatKey') || '').trim();
    const cfg = getConfig();
    const persona = resolvePersona(cfg, chatKey);
    return json(res, 200, {
      ...personaStateSnapshot(persona),
      persona: persona.botName || '',
      chatKey
    });
  });
  registerRuntimeDiagnostics(router, { json, getConfig, dataDir: DATA_DIR, onebot, getReconnectStats });
  registerStatusRoutes(router, {
    json, getConfig, sessions, onebot, orchestrator, incidentPilotStatus,
    effects, uiDir: UI_DIR, version: PKG.version, getConfigConflict,
    buildUsageStats, buildUsageBreakdown,
    getPendingFriendCount: () => Number(identityPilot?.status()?.incomingFriendRequest?.counts?.pending) || 0
  });

  registerConfigRoutes(router, {
    json, readBody, getConfig, updateConfig, auditWrite, emit, log,
    store, orchestrator, sessions, mcpManager, pluginRegistry,
    dailyMoments, lifeFeed, qzoneInteractions, groupDigest, adminBriefing,
    safeConfigWithAsrStatus,
    syncIncidentPilot, syncIdentityPilot, syncSlangPilot,
    getConfigConflict, getBoundServerHost,
    dataDir: DATA_DIR, configLog: moduleLog('config'), mcpLog: moduleLog('mcp'), stableJson
  });

  // 群游戏结束 / 群日报 / 管理员早报 / 提醒 管理
  registerManagerRoutes(router, { json, readBody, auditWrite, getConfig, groupGame, groupDigest, adminBriefing, reminders });

  // 生活层（见闻）
  registerLifeFeedRoutes(router, { json, readBody, lifeFeed, auditWrite, orchestrator });

  // 数据备份/恢复（队列与维护状态都在模块内）
  registerBackupRoutes(router, { json, readBody, auditWrite });
  registerPilotActions({
    router, store, json, getIdentityPilot: () => identityPilot, readBody, qzoneInteractions,
    dailyMoments, emit, sessions, orchestrator, getIncidentPilot: () => incidentPilot,
    getSlangPilot: () => slangPilot, auditWrite, effects, incidentPilotStatus
  });
  // ── 启停 ──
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
      pluginsStarted = true;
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
      // 协议端自动更新：首检延迟 2 分钟（别跟启动抢 IO），之后每 6 小时一轮；开关默认关
      clearTimeout(snowlumaAutoTimer);
      snowlumaAutoStopped = false;
      snowlumaAutoTimer = setTimeout(() => { snowlumaAutoCheck({ first: true }); }, 120_000);
      snowlumaAutoTimer.unref?.();
    }
    startDatabaseMonitor();
    log(`控制台已就绪：http://${serverCfg.host}:${port} (${getConfig().runtime.mode})`);
    log(`OneBot: ws=${getConfig().onebot?.wsUrl} http=${getConfig().onebot?.httpUrl}`);
    log(`模型: ${getConfig().api.model || '（未设置，请在设置里选择）'} @ ${getConfig().api.baseUrl}`);
    return port;
  }

  function stopProducers(run) {
    pluginsStarted = false;
    clearTimeout(timeControlTimer);
    clearInterval(freshnessTimer);
    clearInterval(sseHeartbeat);
    snowlumaAutoStopped = true;
    clearTimeout(snowlumaAutoTimer);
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

  function stopPilots(run) {
    const tasks = [
      run('identity', () => identityPilot?.stop()), run('slang', () => slangPilot?.stop()),
      run('incident', () => incidentPilot?.stop())
    ];
    identityPilot = slangPilot = incidentPilot = null;
    return tasks;
  }

  function stop() {
    if (stopping) return stopping;
    const { promise, resolve, reject } = Promise.withResolvers();
    stopping = promise;
    drainApplication({
      graceMs: shutdownGraceMs, log, stopIngress, abortIngress, onebot, orchestrator, stopProducers,
      dailyMoments, lifeFeed, qzoneInteractions, groupGame, groupDigest, adminBriefing,
      styleDistiller, autoUpdate, pluginRegistry, mcpManager, livingMemory, sender,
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

  return {
    server,
    onebot,
    store,
    memory,
    livingMemory,
    stickers,
    sender,
    sessions,
    orchestrator,
    dailyMoments,
    lifeFeed,
    qzoneInteractions,
    socialTopology,
    assetObserver,
    autoUpdate,
    // 用 getter/setter（而不是普通属性）：测试与运维可以整体替换更新器，
    // 路由闭包读的就是同一个变量（app.onebot 那类注入点同理）
    get snowlumaUpdater() { return snowlumaUpdater; },
    set snowlumaUpdater(next) { snowlumaUpdater = next; },
    get incidentPilot() { return incidentPilot; },
    incidentPilotStatus,
    // 每日台账保留期清理的任务清单（server.js 的 core/ledger-retention.js 调度用）
    retentionPruneTargets,
    snowlumaBaselineAlign,
    captureIncident(error, context = {}) {
      return incidentPilot?.capture(error, context) || null;
    },
    get identityPilot() { return identityPilot; },
    identityPilotStatus,
    get slangPilot() { return slangPilot; },
    slangPilotStatus,
    start,
    stop,
    emit,
    getConfig,
    updateConfig,
    // 外部模块注册控制台路由的唯一入口（改进方案 #2 / J.1 的例外路由收口）：
    // 与内部路由共享同一套鉴权（auth 默认 true）、405 与未命中 404 语义。
    addRoute(method, routePath, handler, opts) { router.add(method, routePath, handler, opts); },
    // 路由清单快照（getRoutes 与 addRoute 同一口径）：结构拆分时用它证明"注册集合没变"。
    listRoutes() { return router.listRoutes(); },
    // 外部模块写审计（#5）：例外路由（manual-friend-review）用它留痕，语义与内部埋点一致
    // （旁路、脱敏、永不抛；见 core/audit-log.js）。
    auditWrite
  };
}
