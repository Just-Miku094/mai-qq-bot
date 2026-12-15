import { DEFAULT_CONFIG, getConfig } from '../core/config.js';
import { safeFetch } from '../llm/safe-fetch.js';
import { createIndexTextFetcher } from '../plugins/index-fetch.js';
import { fetchPluginIndexes, indexResultForDisplay } from '../plugins/install.js';
import { DEFAULT_MIRROR_PREFIXES } from '../plugins/mirrors.js';
import { PKG } from './static-assets.js';

function createPluginIndexLoader({
  indexRevokedRules, indexRevokedCache, getPluginsStarted, pluginRegistry, log, moduleLog
}) {
  // 索引结果的 10 分钟缓存（声明放在注册表之前：注册表要读它的「被撤回」清单）
  let pluginIndexCache = { key: '', at: 0, result: { plugins: [], skipped: [], sources: [] } };

  // 上次成功读到的索引（失败时回落到它；见 indexResultForDisplay 的注释）
  let lastGoodPluginIndex = null;

  // ── 插件（v1）：列表 / 索引 / 安装 / 卸载 / 启停 / 重载 ───────────────────────────
  // 插件的这些动作**全走这里、不进设置页的保存分支**：装/卸/启停要起停子进程并重排工具表，
  // 是运行时动作而不是配置表单；设置页那一栏只负责渲染与调用这些接口。
  // 索引来源清单：`plugins.indexUrls`（数组，顺序即优先级）+ 旧配置 `plugins.indexUrl`（单条，仍认）。
  // 两者都空 = 不看任何索引（页面上如实说明），不会静默回落到某个内置地址。
  const pluginIndexSources = () => {
    const cfg = getConfig().plugins || {};
    const sources = [];
    const push = (url, name) => {
      const target = String(url || '').trim();
      if (!target || sources.some((item) => item.url === target)) return;
      sources.push({ url: target, name: String(name || '').trim() });
    };
    for (const item of Array.isArray(cfg.indexUrls) ? cfg.indexUrls : []) {
      if (item && typeof item === 'object') push(item.url, item.name);
      else push(item, '');
    }
    // 旧单条配置（plugins.indexUrl）来的那条：如果它就是出厂的那份官方索引，名字就叫"官方索引"，
    // 否则叫"自定义索引" —— 页面上写着"索引来源：自定义索引"会让人以为缺省值被改过
    push(cfg.indexUrl, String(cfg.indexUrl || '').trim() === String(DEFAULT_CONFIG.plugins?.indexUrl || '').trim()
      ? '官方索引'
      : '自定义索引');
    return sources;
  };
  /** 镜像配置：默认用内置前缀列表；`plugins.mirrorPrefixes` 可以改成自己的（空数组＝只用原始地址）。 */
  const pluginMirrorConfig = () => {
    const configured = getConfig().plugins?.mirrorPrefixes;
    return { prefixes: Array.isArray(configured) ? configured : DEFAULT_MIRROR_PREFIXES };
  };

  const loadPluginIndex = async ({ applyRevocation = true } = {}) => {
    const sources = pluginIndexSources();
    const key = sources.map((item) => `${item.name}|${item.url}`).join(' ');
    if (!sources.length) {
      // 用户把索引来源清空（完全离线）：已移除来源的撤回规则不应继续生效。
      const before = indexRevokedRules().slice().sort().join('\n');
      indexRevokedCache.update({ sources: [], configured: [] });
      // 缓存也必须一起清：否则 10 分钟内把同一来源加回来时，下面那行缓存命中会直接返回
      // 旧结果、跳过 indexRevokedCache.update —— 撤回名单保持为空，kill switch 失效。
      pluginIndexCache = { key: '', at: 0, result: { plugins: [], skipped: [], sources: [] } };
      const after = indexRevokedRules().slice().sort().join('\n');
      if (applyRevocation && getPluginsStarted() && after !== before) {
        void pluginRegistry.reconfigure()
          .then(() => log('[plugins] 索引来源已清空，撤回名单已更新，插件已按新名单重排'))
          .catch((error) => log('[plugins] 按新撤回名单重排失败：', error?.message ?? error));
      }
      return { plugins: [], skipped: [], sources: [] };
    }
    if (pluginIndexCache.key === key && Date.now() - pluginIndexCache.at < 10 * 60_000) return pluginIndexCache.result;
    // 索引地址是用户填的 URL → 走 safe-fetch（内网/SSRF/体积/超时都在里面）
    // hostVersion 用于兼容门控（条目标了 minVersion 时判断本机够不够），不是网络参数
    // ⚠️ **索引不走第三方镜像**，只走你配置的那个地址（原始 raw 或你自己的地址）。
    // 因为索引是信任根：镜像能替换"该装什么"（塞一条它自己的插件 + 它自己的 sha256），
    // 而 sha256 只能证明"包与索引里写的一致"——索引被换掉时它救不了你。
    // 包则不同：包被 sha256 钉住，走镜像最多是"取不到"，不可能"取到假的还装上"（见 mirrors.js）。
    // 索引拉不动时的兜底：10 分钟缓存、页面明确报错、把 indexUrls 指向自己的 fork，
    // 以及 raw.githubusercontent.com 超时时自动换 GitHub Contents API（见 index-fetch.js；
    // 仍然只信任 GitHub，不经过第三方 CDN）。
    // 索引是结构化文件，会随条目增多长过网页那份 50KB 上限：给它单独的体积上限
    //（SSRF / 超时 / 重定向守卫仍是 safeFetch 那一套）
    const fresh = await fetchPluginIndexes({
      sources,
      // 原始地址 10 秒（被墙时别让页面干等 25 秒），API 兜底 15 秒；两者都是总截止
      fetchText: createIndexTextFetcher({
        fetchImpl: (url, options) => safeFetch(url, options),
        log: moduleLog('plugins')
      }),
      log: moduleLog('plugins'), hostVersion: PKG.version
    });
    // 拉不到就用上次成功读到的（见 indexResultForDisplay）：索引挂在第三方托管上，偶发超时是常态，
    // 而"这次没拉到"不该让市场变成空的。
    const result = indexResultForDisplay(fresh, lastGoodPluginIndex);
    if (Array.isArray(result.plugins) && result.plugins.length && !result.stale) {
      lastGoodPluginIndex = { at: Date.now(), result };
    }
    // 撤回名单只认**这次真拉到的**（拉不动沿用旧名单，见该函数注释）。
    // 名单变化要立刻反映到正在跑的插件上：启动时那次加载可能输给了 5 秒竞速（请求仍在后台跑），
    // 页面打开/定时刷新也可能在运行中拿到新名单 —— 只在下一轮 start 才生效等于 kill switch 失效。
    const rulesBefore = indexRevokedRules().slice().sort().join('\n');
    indexRevokedCache.update({
      ...fresh,
      // 显式告诉缓存"现在配置着哪些来源"：全部拉取失败时也能正确移除已删来源的规则。
      configured: sources.map((item) => String(item.url || item.name || ''))
    });
    const rulesAfter = indexRevokedRules().slice().sort().join('\n');
    if (applyRevocation && getPluginsStarted() && rulesAfter !== rulesBefore) {
      void pluginRegistry.reconfigure()
        .then(() => log('[plugins] 集中撤回名单有更新，插件已按新名单重排'))
        .catch((error) => log('[plugins] 按新撤回名单重排失败：', error?.message ?? error));
    }
    pluginIndexCache = { key, at: Date.now(), result };
    return result;
  };
  /**
   * 启动阶段取一次索引，只为拿到**集中撤回名单**：否则重启后只要没人打开插件页，
   * 被撤回的插件就会照常跑完整个进程生命周期（kill switch 形同虚设）。
   * 网络抖动不该拖慢启动：最多等 ms 毫秒，拉不到就按本地配置先起，定时刷新会补。
   */
  const warmPluginIndexForRevocation = async (ms = 5000) => {
    if (!pluginIndexSources().length) {
      // 无来源也要走一次 loadPluginIndex：它会清空已移除来源的撤回规则；否则重启后
      // 仍按上一次磁盘里的旧规则拒载插件（2026-10-19 复核 P2）。
      await loadPluginIndex().catch(() => 'failed');
      return 'no-source';
    }
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); timer.unref?.(); });
    try {
      return await Promise.race([
        loadPluginIndex().then(() => 'ok').catch(() => 'failed'),
        timeout
      ]);
    } finally { if (timer) clearTimeout(timer); }
  };
  // 长期运行的进程也要能收到"后来才撤回"：每 6 小时刷一次，名单有变才重排（重排会重启插件进程）
  let pluginIndexRefreshTimer = null;
  const startPluginIndexRefresh = (everyMs = 6 * 60 * 60_000) => {
    if (pluginIndexRefreshTimer) return;
    pluginIndexRefreshTimer = setInterval(() => {
      if (getConfig().plugins?.enabled !== true) return;
      const before = [...indexRevokedRules()].sort().join('\n');
      // applyRevocation:false：定时器自己比较前后并只重排一次。loadPluginIndex 内部默认
      // 也会重排，叠加起来会让所有插件被完整重启两遍。
      void loadPluginIndex({ applyRevocation: false }).then(() => {
        const after = [...indexRevokedRules()].sort().join('\n');
        if (after === before) return null;
        return pluginRegistry.reconfigure()
          .then(() => log('[plugins] 集中撤回名单有更新，插件已按新名单重排'));
      }).catch((error) => log('[plugins] 索引刷新失败（沿用现有名单）：', error?.message ?? error));
    }, Math.max(60_000, Number(everyMs) || 0));
    pluginIndexRefreshTimer.unref?.();
  };
  const stopPluginIndexRefresh = () => {
    if (pluginIndexRefreshTimer) clearInterval(pluginIndexRefreshTimer);
    pluginIndexRefreshTimer = null;
  };

  function invalidateIndex() {
    pluginIndexCache = { key: '', at: 0, result: { plugins: [], skipped: [], sources: [] } };
  }

  return {
    pluginMirrorConfig, loadPluginIndex, warmPluginIndexForRevocation, startPluginIndexRefresh,
    stopPluginIndexRefresh, invalidateIndex
  };
}

export {
  createPluginIndexLoader
};
