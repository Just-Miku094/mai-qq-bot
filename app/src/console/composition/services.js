import path from 'node:path';
import { DATA_DIR, getConfig } from '../../core/config.js';
import { readOwnerUin } from '../../core/notify-owner.js';
import { ReminderStore } from '../../core/reminders.js';
import { LivingMemoryRuntime } from '../../living-memory/runtime.js';
import { addUsage, emptyUsage } from '../../llm/llm.js';
import { McpManager } from '../../mcp/manager.js';
import { OneBotClient } from '../../onebot/onebot.js';
import { SendQueue } from '../../onebot/sender.js';
import { StickerManager } from '../../onebot/sticker-manager.js';
import { createIndexRevokedCache } from '../../plugins/install.js';
import { PluginRegistry } from '../../plugins/registry.js';
import { vendorOfBaseUrl } from '../../pricing/model-prices.js';

// The transport keeps late-bound callbacks. It does not start receiving until start().
export function createConsoleServices({
  cfg, log, store, sessions, emit, moduleLog, getIncidentPilot, handleOneBotEvent
}) {
  const livingMemory = new LivingMemoryRuntime({
    messageStore: store,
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
      getIncidentPilot()?.capture(error, {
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
    onIncident: (error, context) => getIncidentPilot()?.capture(error, context)
  });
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
  return {
    livingMemory, onebot, stickers, sender, reminders, indexRevokedCache, indexRevokedRules,
    pluginRegistry, freshnessTimer, mcpManager
  };
}
