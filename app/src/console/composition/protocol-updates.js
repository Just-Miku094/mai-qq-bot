import path from 'node:path';
import { DATA_DIR, getConfig } from '../../core/config.js';
import { isContainerRuntime } from '../../core/runtime.js';
import { baselineAlignDecision, createSnowlumaUpdater } from '../../core/snowluma-update.js';

export function createProtocolUpdates({ log }) {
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
  function scheduleFirstCheck() {
    // 协议端自动更新：首检延迟 2 分钟（别跟启动抢 IO），之后每 6 小时一轮；开关默认关
    clearTimeout(snowlumaAutoTimer);
    snowlumaAutoStopped = false;
    snowlumaAutoTimer = setTimeout(() => { snowlumaAutoCheck({ first: true }); }, 120_000);
    snowlumaAutoTimer.unref?.();
  }

  function stopChecks() {
    snowlumaAutoStopped = true;
    clearTimeout(snowlumaAutoTimer);
  }

  return {
    snowlumaDir, snowlumaBaselineAlign, scheduleFirstCheck, stopChecks,
    get updater() { return snowlumaUpdater; },
    set updater(next) { snowlumaUpdater = next; }
  };
}
