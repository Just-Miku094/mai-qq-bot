import { $ } from '../core/dom.js';

async function probeConsoleReady({ hideLoading, pollUntilReady, state, loadOverview, loadMemoryView, loadSessions, refreshStatus }) {
  for (let i = 0; i < 90; i++) {
    if (await pollUntilReady()) break;
    // 未登录时服务已经可达。登录成功会刷新页面，此前无需继续探测。
    if ($('#console-login')?.open) return false;
    // 头 3 秒用短间隔（服务通常立刻可用，短间隔能让首屏更快进入），之后退回 1 秒避免空转
    await new Promise((r) => setTimeout(r, i < 12 ? 250 : 1000));
  }
  hideLoading();
  refreshStatus();
  // 首屏：默认落在「总览」——这里要显式拉一次（switchTab 只在点击时触发，
  // 启动时 DOM 上已经标好 active 类，不会自己加载）
  if (state.tab === 'overview') loadOverview();
  if (state.tab === 'sessions') loadSessions();
  if (state.tab === 'memory') loadMemoryView();
}

export { probeConsoleReady };
