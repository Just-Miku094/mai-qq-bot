import { recoverRuntimeTransition } from '../core/runtime-transition.js';
import { DATA_DIR, getConfig, singleInstanceLockEnabled, updateConfig } from '../core/config.js';
import { EffectLedger } from '../core/effects.js';
import { acquireInstanceLock } from '../core/instance-lock.js';
import { createLogger } from '../core/logger.js';
import { SessionRegistry } from '../core/sessions.js';
import { ChatStore } from '../core/store.js';
import { MemoryStore } from '../memory/memory.js';
import { createAsrInstaller } from './asr-installer.js';
import { createIngress } from './ingress.js';
import { createDatabaseMonitor } from './database-monitor.js';
import { createConsoleEvents } from './composition/events.js';
import { createConsoleFeatures } from './composition/features.js';
import { createConsoleLifecycle } from './composition/lifecycle.js';
import { createConsoleMaintenance, initializePrices } from './composition/maintenance.js';
import { createConsolePilots } from './composition/pilots.js';
import { createProtocolUpdates } from './composition/protocol-updates.js';
import { createConsoleRoutes } from './composition/routes.js';
import { createConsoleServices } from './composition/services.js';

export { sessionsDirSignature, usageCacheSignature } from './usage-report.js';

// Linux 服务总装：OneBot 事件接入 → 存储 → 编排器；HTTP API + SSE 给 UI。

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
  const lock = !singleInstanceLockEnabled()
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
  const recovery = recoverRuntimeTransition();
  const cfg = getConfig();
  // 过宽的可信代理网段等于让同网段任意主机自选限流键；启动时明确告警一次。
  for (const rule of Array.isArray(cfg.server?.trustedProxies) ? cfg.server.trustedProxies : []) {
    const bits = Number(String(rule).split('/')[1]);
    if (String(rule).includes('/') && (!Number.isFinite(bits) || bits <= 8)) {
      log(`[console] server.trustedProxies 含过宽网段 ${rule}：同网段主机可伪造 X-Forwarded-For，建议只填反代自身地址`);
    }
  }
  const databaseMonitor = createDatabaseMonitor(DATA_DIR);
  const events = createConsoleEvents({
    log, sseBacklogLimit, sseHeartbeatMs, getSessions: () => sessions, getStore: () => store
  });
  const { emit } = events;
  const asr = createAsrInstaller({ emit, asrInstaller });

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
  const protocol = createProtocolUpdates({ log });
  let pilots = null;
  const getIncidentPilot = () => pilots?.incidentPilot ?? null;
  const getIdentityPilot = () => pilots?.identityPilot ?? null;
  const moduleLog = (source) => (...args) => {
    log(...args);
    // 只有调用方显式传了 Error 实例才进异常面板。此前对纯文本日志合成 Error 并记成
    // severity:'error' —— "已排程/报名/满员/跳过"这类信息性日志全部变成管理员告警，
    // 群日报/群游戏一开就是持续告警风暴（2026-10-07 复审 P2）。各模块记录真实异常时
    // 必须把 catch 到的 Error 传进来，别只拼 message。
    const supplied = args.find((value) => value instanceof Error);
    if (!supplied) return;
    getIncidentPilot()?.capture(supplied, {
      source,
      category: 'module',
      severity: 'error'
    });
  };

  const services = createConsoleServices({
    cfg, log, store, sessions, emit, moduleLog, getIncidentPilot,
    handleOneBotEvent: (event) => intake.handleOneBotEvent(event)
  });
  const { onebot, sender, stickers, pluginRegistry, livingMemory } = services;
  const features = createConsoleFeatures({
    services, store, sessions, effects, memory, emit, log, moduleLog, getIdentityPilot, getIncidentPilot
  });
  const { adminServices, groupGame, orchestrator, heartFlow, dailyMoments, lifeFeed,
    qzoneInteractions, socialTopology } = features;
  if (recovery) orchestrator.pauseReason = 'runtime-transition';
  pilots = createConsolePilots({
    onebot, store, sessions, emit, log, moduleLog, autoUpdateOptions, stickers, memory
  });
  const { assetObserver, autoUpdate, identityPilotStatus, incidentPilotStatus,
    slangPilotStatus, sendIdentityAdminText } = pilots;
  const maintenance = createConsoleMaintenance({ store, sessions, effects, memory, pilots, orchestrator, log });
  const { retentionPruneTargets } = maintenance;
  const { snowlumaBaselineAlign } = protocol;

  const intake = createIngress({
    onebot, log, store, emit, adminServices, groupGame, getIdentityPilot,
    getSlangPilot: () => pilots.slangPilot, pluginRegistry, stickers, livingMemory, orchestrator, heartFlow,
    sendIdentityAdminText, sender
  });
  const { isStopping, scheduleCatchUp } = intake;
  // OneBot 连接状态推送
  onebot.onStatus((status) => {
    emit('onebot-status', status);
    if (status.connected && onebot.selfId && !isStopping()) pilots.incidentPilot?.resumeNotifications();
    if (status.connected && onebot.selfId && !isStopping()) autoUpdate?.resumeNotifications();
    // 连上（含重连）就补一次：把重启/断线期间漏掉的消息捞回来
    scheduleCatchUp(status);
  });

  // The loader must observe the startup flag after pluginRegistry.start() resolves.
  const pluginState = { pluginsStarted: false };
  const http = createConsoleRoutes({
    services, features, pilots, protocol, events, asr, intake, store, memory, sessions,
    effects, visionScan, log, moduleLog, pluginState
  });
  const { server, router, auditWrite } = http;
  initializePrices(getConfig(), router, http.priceSignal);
  const { start, stop } = createConsoleLifecycle({
    instanceLock, log, shutdownGraceMs, services, features, pilots, protocol, events, asr,
    maintenance, databaseMonitor, intake, http, pluginState, store, memory, sessions, effects
  });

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
    get snowlumaUpdater() { return protocol.updater; },
    set snowlumaUpdater(next) { protocol.updater = next; },
    get incidentPilot() { return pilots.incidentPilot; },
    incidentPilotStatus,
    // 每日台账保留期清理的任务清单（server.js 的 core/ledger-retention.js 调度用）
    retentionPruneTargets,
    snowlumaBaselineAlign,
    captureIncident(error, context = {}) {
      return pilots.incidentPilot?.capture(error, context) || null;
    },
    get identityPilot() { return pilots.identityPilot; },
    identityPilotStatus,
    get slangPilot() { return pilots.slangPilot; },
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
