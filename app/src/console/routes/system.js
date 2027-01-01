import { SEARCH_CREDENTIAL_FIELDS } from '../config/service-credentials.js';
import { deviceGuard } from '../config/device-guard.js';
import fs from 'node:fs';
import path from 'node:path';
import { queryAudit } from '../../core/audit-log.js';
import { DATA_DIR, getConfig, updateConfig } from '../../core/config.js';
import { runHealthCheck } from '../../core/health-check.js';
import { hostStats } from '../../core/host-stats.js';
import { visionResultHandler } from './console-probes.js';
import { containerUpdateHint, isContainerRuntime } from '../../core/runtime.js';
import { todayKey } from '../../core/util.js';
import { llmRuntimeStats } from '../../llm/llm.js';
import { TTS_SERVICES } from '../../llm/tts-presets.js';
import { channelPriceStatus } from '../../pricing/channel-prices.js';
import {
  costModeOf, listModelAliases, listOfficialPrices, resolveModelPrice, resolveOfficialPrice, vendorOfConfig
} from '../../pricing/model-prices.js';
import { priceFeedStatus } from '../../pricing/price-feed.js';
import { registerSocialTopologyRoutes } from '../../social/console-routes.js';
import {
  PLATFORM_DEFAULT_OFF, PLATFORM_GATE_LABELS, PLATFORM_QUOTA_DEFAULTS, PLATFORM_TOOL_GATES, platformQuotaUsage
} from '../../tools/tools-core.js';
import { loginGate, sameSecret } from '../http-auth.js';
import { integrationStatus, updateSnowLumaPassword } from '../integrations.js';
import { PKG } from '../static-assets.js';
import { buildUsageStats } from '../usage-report.js';

/**
 * 设置页「模型价格」要的一整组数据。
 * GET /api/model-prices 与「立即拉取」共用同一个形状 —— 少一个字段，
 * 前端替换状态后就会当场显示错价（渠道价/别名/渠道价目表丢失）。
 */
function modelPricesPayload(modelOverride = null) {
  const cfg = getConfig();
  const model = String(modelOverride || cfg.api?.model || '');
  // currentDetail：完整的解析链路（渠道价 → 自定义价 → 账户口径 → 渠道价目表 →
  // 官方/远程表 → 兜底 → 未定价，以及走了别名还是近似）。界面据此解释"这个价是哪来的"。
  const vendor = vendorOfConfig(cfg) || '';
  return {
    prices: listOfficialPrices(),
    current: resolveOfficialPrice(model),
    currentVendor: vendor,
    currentDetail: { model, vendor, ...resolveModelPrice(model, cfg, null, { vendor }) },
    aliases: listModelAliases(),
    costMode: costModeOf(cfg),
    channelFeeds: channelPriceStatus(),   // 每渠道一份价目表的状态
    remote: priceFeedStatus()   // 远程价格表状态（设置页展示：来源/时间/条目数/错误）
  };
}

function registerSystemRoutes({
  router, json, onebot, sessions, store, pluginRegistry, mcpManager, metrics, readBody, setConsoleCookie,
  auditWrite, writeConsoleAccess, log, tokenFpOf, sseClients, getAutoUpdate, snowlumaDir, getSnowlumaUpdater,
  visionScan, dailyMoments, qzoneInteractions, socialTopology, memory, emit, groupGame, groupDigest, adminBriefing,
  identityPilotStatus, slangPilotStatus, incidentPilotStatus
}) {
  router.add('GET', '/healthz', async (req, res) => {
    // 给拨测/uptime 监控用：无鉴权，但只含版本与连接状态，不带任何配置
    return json(res, 200, {
      ok: true,
      name: PKG.name,
      version: PKG.version,
      uptimeSeconds: Math.round(process.uptime()),
      onebotConnected: Boolean(onebot?.connected),
      timestamp: Date.now()
    });
  }, { auth: false });

  // 用量统计要读会话文件；指标抓取可能很频繁，缓存 60 秒，避免每次 scrape 都把磁盘扫一遍。
  let metricsUsageCache = { at: 0, value: null };
  function metricsUsageToday() {
    const now = Date.now();
    if (now - metricsUsageCache.at < 60000) return metricsUsageCache.value;
    let value = null;
    try {
      const usage = buildUsageStats({ range: 'today' });
      // 与 /api/status 同口径：台账包含记忆整理/日报等不写 session 的后台调用，
      // 监控里的今日花费不能系统性偏低（2026-11-01 盲审 P2）。
      const ledgerCost = Number(sessions.todayUsage(todayKey())?.estimatedYuan) || 0;
      value = {
        calls: Number(usage?.totals?.runs) || 0,
        cost: Math.round(Math.max(Number(usage?.totals?.cost) || 0, ledgerCost) * 10000) / 10000,
        promptTokens: Number(usage?.totals?.promptTokens) || 0,
        completionTokens: Number(usage?.totals?.completionTokens) || 0,
        totalTokens: Number(usage?.totals?.totalTokens) || 0
      };
    } catch { value = null; }
    metricsUsageCache = { at: now, value };
    return value;
  }

  router.add('GET', '/api/metrics', async (req, res, params, url) => {
    const memory = process.memoryUsage();
    const queues = store.queueStats?.() || { byState: {}, oldestAt: 0, oldestAgeMs: 0 };
    const outbox = store.outboxStats?.() || { total: 0, byState: {} };
    const usage = metricsUsageToday();
    const llm = {
      ...llmRuntimeStats,
      callsToday: usage?.calls ?? 0,
      costToday: usage?.cost ?? 0,
      promptTokensToday: usage?.promptTokens ?? 0,
      completionTokensToday: usage?.completionTokens ?? 0,
      totalTokensToday: usage?.totalTokens ?? 0
    };
    const plugins = (pluginRegistry.list?.().plugins || []).map((plugin) => ({
      id: plugin.id,
      state: plugin.status?.state || 'unknown',
      rssKb: Number(plugin.status?.rssKb) || 0,
      inFlight: Number(plugin.status?.inFlight) || 0,
      stats: plugin.status?.stats || {}
    }));
    // 指标页要能一眼回答“群里不回话是卡在哪”：unknown/held 是发送链，
    // MCP 重启次数是工具链，磁盘水位是所有链的共同前提。
    const unknown = store.unknownSummaryAll?.() || { total: 0, oldestAgeMs: 0 };
    const mcpRows = typeof mcpManager?.status === 'function' ? mcpManager.status() : [];
    const mcp = {
      restarting: mcpRows.filter((row) => row.restarting).length,
      restartAttempts: mcpRows.reduce((sum, row) => sum + (Number(row.restartAttempts) || 0), 0),
      permissionActive: mcpRows.filter((row) => row.permissionActive).length,
      servers: mcpRows.map((row) => ({
        id: row.id,
        ready: row.ready === true,
        restarting: row.restarting === true,
        restartAttempts: Number(row.restartAttempts) || 0,
        permissionIsolation: row.permissionIsolation === true,
        permissionActive: row.permissionActive === true
      }))
    };
    let host = null;
    try { host = hostStats({ dir: DATA_DIR }); } catch { host = null; }
    const snapshot = {
      ok: true,
      timestamp: Date.now(),
      process: {
        uptimeSeconds: Math.round(process.uptime()),
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal
      },
      http: metrics.snapshot(),
      onebot: {
        connected: Boolean(onebot?.connected),
        sendFailures: Number(outbox?.byState?.failed) || 0
      },
      outbox,
      unknown,
      queues,
      mcp,
      host: host ? { mem: host.mem, disk: host.disk } : null,
      llm,
      plugins
    };
    if (String(url.searchParams.get('format') || '').toLowerCase() === 'prometheus') {
      const lines = [
        '# HELP qqagent_uptime_seconds Process uptime.',
        '# TYPE qqagent_uptime_seconds gauge',
        `qqagent_uptime_seconds ${snapshot.process.uptimeSeconds}`,
        '# TYPE qqagent_http_requests_total counter',
        `qqagent_http_requests_total ${snapshot.http.requests.total}`,
        '# TYPE qqagent_outbox_pending gauge',
        `qqagent_outbox_pending ${Number(outbox?.byState?.sending) || 0}`,
        '# TYPE qqagent_outbox_failed gauge',
        `qqagent_outbox_failed ${Number(outbox?.byState?.failed) || 0}`,
        '# TYPE qqagent_inbound_pending gauge',
        `qqagent_inbound_pending ${Number(queues?.byState?.pending) || 0}`,
        '# TYPE qqagent_inbound_oldest_age_seconds gauge',
        `qqagent_inbound_oldest_age_seconds ${Math.round((Number(queues?.oldestAgeMs) || 0) / 1000)}`,
        '# TYPE qqagent_outbox_unknown gauge',
        `qqagent_outbox_unknown ${Number(unknown?.total) || 0}`,
        '# TYPE qqagent_outbox_unknown_oldest_age_seconds gauge',
        `qqagent_outbox_unknown_oldest_age_seconds ${Math.round((Number(unknown?.oldestAgeMs) || 0) / 1000)}`,
        '# TYPE qqagent_mcp_restart_attempts_total gauge',
        `qqagent_mcp_restart_attempts_total ${mcp.restartAttempts}`,
        '# TYPE qqagent_mcp_restarting gauge',
        `qqagent_mcp_restarting ${mcp.restarting}`,
        '# TYPE qqagent_disk_used_ratio gauge',
        `qqagent_disk_used_ratio ${(Number(snapshot.host?.disk?.usedPercent) || 0) / 100}`,
        '# TYPE qqagent_llm_requests_total counter',
        `qqagent_llm_requests_total ${llm.requests}`,
        '# TYPE qqagent_llm_failures_total counter',
        `qqagent_llm_failures_total ${llm.failures}`,
        '# TYPE qqagent_llm_retries_total counter',
        `qqagent_llm_retries_total ${llm.retries}`,
        '# TYPE qqagent_llm_cost_today gauge',
        `qqagent_llm_cost_today ${llm.costToday}`,
        '# TYPE qqagent_event_loop_utilization gauge',
        `qqagent_event_loop_utilization ${snapshot.http.eventLoop?.utilization ?? 0}`,
        '# TYPE qqagent_onebot_connected gauge',
        `qqagent_onebot_connected ${snapshot.onebot.connected ? 1 : 0}`
      ];
      for (const [bucket, count] of Object.entries(snapshot.http.requests.byStatus)) {
        lines.push(`qqagent_http_responses_total{class="${bucket}"} ${count}`);
      }
      for (const [state, count] of Object.entries(outbox?.byState || {})) {
        lines.push(`qqagent_outbox{state="${state}"} ${count}`);
      }
      for (const [state, count] of Object.entries(queues?.byState || {})) {
        lines.push(`qqagent_inbound_queue{state="${state}"} ${count}`);
      }
      for (const plugin of plugins) {
        lines.push(`qqagent_plugin_up{id="${plugin.id}"} ${plugin.state === 'running' ? 1 : 0}`);
      }
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(`${lines.join('\n')}\n`);
      return;
    }
    return json(res, 200, snapshot);
  });

  // 最近一次巡检结果（health.json 由 ops health-check 写；控制台只读）
  router.add('GET', '/api/health', async (req, res) => {
    let health = null;
    try { health = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'health.json'), 'utf8')); } catch { health = null; }
    return json(res, 200, { ok: true, health });
  });

  router.add('POST', '/api/login', async (req, res) => {
    const origin = String(req.headers.origin || '');
    if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
      return json(res, 403, { error: 'Invalid origin' });
    }
    const gate = loginGate(req);
    if (!gate.ok) return json(res, 429, { error: `尝试过于频繁，请 ${gate.retryAfterSec} 秒后再试` });
    const body = await readBody(req);
    const token = getConfig().server.token;
    // timing-safe 比较：全项目统一 sameSecret 口径（这里原来是唯一的普通 !==，修复遗漏）。
    if (!token || !sameSecret(String(body?.token ?? ''), token)) {
      gate.fail();
      return json(res, 401, { error: 'Token 不正确' });
    }
    gate.clear();
    setConsoleCookie(req, res, token);
    return json(res, 200, { ok: true });
  }, { auth: false });

  router.add('POST', '/api/console-token', async (req, res) => {
    const body = await readBody(req);
    const current = String(body.currentToken ?? '');
    const next = String(body.newToken ?? '').trim();
    const confirm = String(body.confirmToken ?? '').trim();
    if (!sameSecret(current, getConfig().server.token)) {
      // 凭据相关的失败也留痕（#5 埋点口径：成功 + 异常 + 凭据校验失败；普通参数校验 4xx 不记）
      auditWrite('console-token.rotate', 'server.token', { req, ok: false, error: '当前 Token 不正确' });
      return json(res, 403, { error: '当前 Token 不正确' });
    }
    if (!/^[A-Za-z0-9._~-]{16,128}$/.test(next)) {
      return json(res, 400, { error: '新 Token 必须为 16-128 位字母、数字或 . _ ~ -' });
    }
    if (next !== confirm) return json(res, 400, { error: '两次输入的新 Token 不一致' });
    if (sameSecret(next, getConfig().server.token)) return json(res, 400, { error: '新 Token 不能与当前 Token 相同' });
    updateConfig({ server: { token: next } });
    let accessFileUpdated = true;
    try { writeConsoleAccess(next); }
    catch (error) {
      accessFileUpdated = false;
      log('[console] Token 已更新，但 console-access.txt 写入失败:', error?.message ?? error);
    }
    // 审计（#5）：只记前后指纹（sha256 前 8 位），令牌明文既不落盘也不进日志；
    // 换令牌前后可对账（旧指纹来自本次鉴权用的令牌，新指纹来自刚设置的值）。
    auditWrite('console-token.rotate', 'server.token', {
      req,
      before: { tokenFp: String(req.consoleTokenFp ?? '') },
      after: { tokenFp: tokenFpOf(next), accessFileUpdated }
    });
    setConsoleCookie(req, res, next);
    for (const client of sseClients) client.end();
    sseClients.clear();
    return json(res, 200, { ok: true, accessFileUpdated });
  });

  router.add('GET', '/api/audit', async (req, res, params, url) => {
    // 审计留痕查询（#5）：默认 200 条、硬上限 500（core 里再兜一次），before = ts 游标。
    // 不做全量导出；config.update 类的记录含前后快照（单条可达数十 KB），翻页取即可。
    const limit = Number(url.searchParams.get('limit') || 0) || 200;
    const beforeTs = Number(url.searchParams.get('before') || 0) || 0;
    return json(res, 200, queryAudit({ limit, beforeTs }));
  });

  router.add('GET', '/api/api-key', async (req, res) => {
    const blocked = deviceGuard(router, { json }).check(req, res);
    if (blocked) return blocked.response;
    return json(res, 200, { apiKey: String(getConfig().api.apiKey || '') });
  }, { keyEndpoint: true });

  router.add('GET', '/api/fallback-key', async (req, res) => {
    const blocked = deviceGuard(router, { json }).check(req, res);
    if (blocked) return blocked.response;
    return json(res, 200, { apiKey: String(getConfig().api?.fallback?.apiKey || '') });
  }, { keyEndpoint: true });

  router.add('GET', '/api/search-key', async (req, res, params, url) => {
    const blocked = deviceGuard(router, { json }).check(req, res);
    if (blocked) return blocked.response;
    const field = String(url.searchParams.get('field') || '');
    // 自定义搜索服务的 Key 不走这里（它们存在 webSearch.providers 数组里，
    // 由 /api/search-providers 管理，且添加时是一次性输入，不提供明文回读）。
    if (!SEARCH_CREDENTIAL_FIELDS.includes(field)) return json(res, 400, { error: '未知搜索服务' });
    return json(res, 200, { apiKey: String(getConfig().webSearch?.[field]?.apiKey || '') });
  }, { keyEndpoint: true });

  // OneBot 的 WS / HTTP 令牌：与聊天模型 Key 一样属"填过就看不见"的密钥
  // （/api/config 按字段名 accessToken/httpAccessToken 统一脱敏），
  // 控制台里因此需要一条回读明文的受守卫端点才能做「显示」。
  // HTTP 没有独立令牌时读回空串。运行时继承的 WS 令牌不在这里回显。
  router.add('GET', '/api/onebot-key', async (req, res, params, url) => {
    const blocked = deviceGuard(router, { json }).check(req, res);
    if (blocked) return blocked.response;
    const field = String(url.searchParams.get('field') || '');
    if (!['ws', 'http'].includes(field)) return json(res, 400, { error: '未知字段（可选 ws / http）' });
    const key = field === 'ws' ? 'accessToken' : 'httpAccessToken';
    return json(res, 200, { token: String(getConfig().onebot?.[key] || '') });
  }, { keyEndpoint: true });

  router.add('GET', '/api/events', async (req, res) => {
    // SSE：鉴权由路由表默认 auth:true 统一执行（原实现里手写的 authorize 已删）
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive'
    });
    if (sseClients.size >= 32) {
      const oldest = sseClients.values().next().value;
      if (oldest) { sseClients.delete(oldest); try { oldest.end(); } catch { /* 客户端可能已断开 */ } }
    }
    res.write('event: hello\ndata: {}\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  });

  router.add('GET', '/api/integrations/status', async (req, res) => json(res, 200, await integrationStatus()));
  router.add('GET', '/api/auto-update/status', async (req, res) => json(res, 200, getAutoUpdate().status()));
  // 协议端（SnowLuma）版本 / 更新 / 回滚：控制台「设置 → OneBot」页用
  // 主机资源（只读）：总览页用。取不到的项返回 null，接口本身不因为某个指标失败而 500。
  router.add('GET', '/api/host', async (req, res) => json(res, 200, { ok: true, ...hostStats({ dir: DATA_DIR }) }));

  // 一键体检：复用 `ops health-check` 的同一份巡检（控制台/协议端/入站/磁盘/更新），
  // 只读、不通知 owner。控制台把失败项直接列出来，用户不用再 ssh 跑命令。
  // 并发/落盘约束：一次只允许一个体检；跳过全库 integrity_check 和 health.json 写入，
  // 否则同步 DatabaseSync 会卡住事件循环，并覆盖定时巡检的连击状态。
  let healthCheckInFlight = null;
  router.add('POST', '/api/health/check', async (req, res) => {
    if (healthCheckInFlight) {
      return json(res, 429, { busy: true, error: '体检正在进行中，请稍候' });
    }
    const cfgNow = getConfig();
    const onebotPort = Number(cfgNow.onebot?.httpPort) || 3000;
    const onebotHttpUrl = String(cfgNow.onebot?.httpUrl || '').trim()
      || `http://127.0.0.1:${onebotPort}`;
    const task = (async () => runHealthCheck({
      dataDir: DATA_DIR,
      mode: String(cfgNow.runtime?.mode || 'active'),
      consolePort: Number(cfgNow.server?.port) || Number(process.env.QQ_AGENT_SERVER_PORT) || 3210,
      onebotHttpPort: onebotPort,
      onebotHttpUrl,
      onebotToken: String(cfgNow.onebot?.httpAccessToken || cfgNow.onebot?.accessToken || ''),
      containerRuntime: isContainerRuntime(),
      snowlumaDir,
      service: '',
      notify: null,
      persist: false,
      integrityCheck: false,
      mcpStatus: mcpManager.status()
      // 不注入 sudoDockerProbe：巡检默认会试一次 `sudo -n docker`（8 秒上限）。
      // 固定成 false 会让"直连不可用但 sudo 回退可用"的机器在控制台里假红。
    }))();
    healthCheckInFlight = task;
    try {
      const result = await task;
      return json(res, 200, { healthy: result.healthy, checks: result.checks });
    } catch (error) {
      log('[console] health check failed:', error?.message ?? error);
      return json(res, 200, {
        healthy: false,
        checks: [],
        error: String(error?.message ?? error)
      });
    } finally {
      if (healthCheckInFlight === task) healthCheckInFlight = null;
    }
  });
  router.add('GET', '/api/snowluma/version', async (req, res) => {
    const st = await getSnowlumaUpdater().status();
    const auto = getConfig().autoUpdate?.snowluma || {};
    return json(res, 200, {
      ...st,
      // 容器模式：协议端由 compose 管，版本信息仍可展示，但"一键更新/回滚"不可用。
      container: isContainerRuntime(),
      auto: {
        enabled: auto.enabled === true,
        image: String(auto.image || ''),
        followBaseline: auto.followBaseline !== false
      }
    });
  });
  router.add('POST', '/api/snowluma/update', async (req, res) => {
    if (isContainerRuntime()) {
      return json(res, 409, { ok: false, error: containerUpdateHint() });
    }
    const body = await readBody(req);
    const to = String(body?.to || getConfig().autoUpdate?.snowluma?.image || '').trim();
    const result = await getSnowlumaUpdater().update({ to, dryRun: body?.dryRun === true });
    auditWrite('snowluma-update', result.to || 'protocol', {
      req, ok: result.ok !== false, error: result.error || '',
      changed: { from: result.from, to: result.to, rolledBack: result.rolledBack === true }
    });
    return json(res, result.ok ? 200 : 500, result);
  });
  router.add('POST', '/api/snowluma/rollback', async (req, res) => {
    if (isContainerRuntime()) {
      return json(res, 409, { ok: false, error: containerUpdateHint() });
    }
    const result = await getSnowlumaUpdater().rollback();
    auditWrite('snowluma-rollback', result.to || 'protocol', {
      req, ok: result.ok !== false, error: result.error || ''
    });
    return json(res, result.ok ? 200 : 500, result);
  });
  const priceRead = project => async (req, res, params, url) => {
    const guard = deviceGuard(router, { json });
    const blocked = guard.check(req, res, false);
    if (blocked) return blocked.response;
    if (guard.sent(req)) guard.header(res, getConfig());
    return json(res, 200, project(url));
  };
  router.add('GET', '/api/channel-prices', priceRead(() => ({ ok: true, feeds: channelPriceStatus() })));
  router.add('GET', '/api/model-prices', priceRead(url => modelPricesPayload(url.searchParams.get('model'))));
  router.add('GET', '/api/vision/results', visionResultHandler(router, { json, visionScan }));
  router.add('GET', '/api/daily-moments/status', async (req, res) => json(res, 200, dailyMoments.status()));
  router.add('GET', '/api/qzone-interactions/status', async (req, res) => json(res, 200, qzoneInteractions.status()));
  registerSocialTopologyRoutes(router, { json, readBody, socialTopology, memory, onebot, auditWrite, emit });
  router.add('GET', '/api/group-game/status', async (req, res) => json(res, 200, groupGame.status()));
  router.add('GET', '/api/group-digest/status', async (req, res) => json(res, 200, groupDigest.status()));
  router.add('GET', '/api/admin-briefing/status', async (req, res) => json(res, 200, adminBriefing.status()));
  router.add('GET', '/api/tts/presets', async (req, res) => json(res, 200, { ok: true, services: TTS_SERVICES }));
  // 「平台能力」页的元数据：键 → 标签 / 它管的工具 / 默认取向（"默认关"的三项在 UI 上要标注）。
  // 让 UI 从服务端拿这份清单，而不是在 ui/ 里再抄一份 —— 抄一份就会在下次拆键时漏掉一半。
  router.add('GET', '/api/platform/gates', async (req, res) => json(res, 200, {
    ok: true,
    gates: Object.entries(PLATFORM_TOOL_GATES).map(([key, tools]) => ({
      key,
      label: PLATFORM_GATE_LABELS[key] || key,
      tools,
      defaultOn: !PLATFORM_DEFAULT_OFF.has(key)
    })),
    quotas: Object.entries(PLATFORM_QUOTA_DEFAULTS).map(([key, value]) => ({ key, default: value }))
  }));
  // 平台写入闸门的当前用量（滑动窗口内）：UI 显示"本小时/今日已用 x / 上限 y"。
  // 注意这是**进程内**计数 —— 控制台与机器人同一进程（src/console/app.js 就是主进程的装配）。
  router.add('GET', '/api/platform/quota-usage', async (req, res) => json(res, 200, { ok: true, quotas: platformQuotaUsage() }));
  router.add('GET', '/api/identity-pilot/status', async (req, res) => json(res, 200, identityPilotStatus()));
  router.add('GET', '/api/slang-pilot/status', async (req, res) => json(res, 200, slangPilotStatus()));
  router.add('GET', '/api/incident-pilot/status', async (req, res) => json(res, 200, incidentPilotStatus()));

  router.add('POST', '/api/integrations/snowluma/password', async (req, res) => {
    const body = await readBody(req);
    try {
      return json(res, 200, await updateSnowLumaPassword(body));
    } catch (error) {
      return json(res, error.httpStatus || 502, {
        error: String(error?.message ?? error)
      });
    }
  });
}

export {
  modelPricesPayload, registerSystemRoutes
};
