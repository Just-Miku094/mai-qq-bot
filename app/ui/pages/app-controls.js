import { api } from '../core/api.js';
import { $, $$ } from '../core/dom.js';

function bindConsoleControls({ readState, resumePause, refreshStatus, bindPeekToggle, switchTab }) {
  const pauseButton = $('#pause-btn');
  const modeSelect = $('#runtime-mode');
  // 旧版 change 处理器会直接发启用请求。只有新版绑定和状态模块同时就绪才放开启用。
  if (modeSelect) modeSelect.dataset.runtimeGuard = '1';
  async function runControl(action) {
    const state = readState();
    if (state.runtimeAction) return;
    if (state.runtimeView) return resumePause({ action });
    // 脚本交错或首轮状态还未到达。旧 resumePause 会把未知参数解释为恢复。
    if (action !== 'pause' && action !== 'observe') return;
    const pause = action === 'pause';
    const owner = state.runtimeAction = {};
    state.runtimeNotice = '';
    pauseButton.disabled = true;
    if (modeSelect) modeSelect.disabled = true;
    try {
      const receipt = await api(pause ? '/api/pause' : '/api/runtime', {
        method: 'POST', body: JSON.stringify(pause ? { paused: true } : { mode: 'observe' })
      });
      if (receipt?.ok !== true || (pause ? receipt.paused !== true : receipt.mode !== 'observe')) throw new Error();
    } catch { state.runtimeNotice = '未核实停用是否已保存，请核对。'; }
    try { await refreshStatus(); } finally {
      if (state.runtimeAction === owner) {
        state.runtimeAction = null;
        pauseButton.disabled = Boolean(state.paused && !state.runtimeView?.version);
        if (modeSelect) modeSelect.disabled = modeSelect.value !== 'active' && (!state.runtimeView?.version || state.runtimeView.recovery);
        if (state.runtimeView) await refreshStatus();
      }
    }
  }
  pauseButton.addEventListener('click', (event) => {
    // 本机回执可能快于双击的第二下，此时按钮文案已经从“暂停”变成“恢复”。
    if (!pauseButton.disabled && !(event.detail > 1)) runControl(readState().paused ? 'resume' : 'pause');
  });

  // 登录框的 Token 是"正在输入"的（没有已保存的明文可回读）→ 本地明文开关，
  // 免得粘贴/手打的 40 位令牌看不出对不对。
  bindPeekToggle('console-token-peek', 'console-token');

  $('#console-login-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const response = await fetch('/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: $('#console-token').value })
    });
    if (response.ok) { location.reload(); return; }
    $('#console-login-error').textContent = 'Token 不正确';
  });

  modeSelect?.addEventListener('change', (event) => {
    const mode = event.target.value;
    const current = (readState().runtimeView || readState().status?.orchestrator)?.mode || '';
    // 选择是请求，不能在预览、确认或写入期间把新状态显示成已生效。
    event.target.value = current;
    if (readState().runtimeAction || event.target.disabled || mode === current) return;
    if (mode === 'active' || mode === 'observe') runControl(mode === 'active' ? 'activate-skip' : 'observe');
  });

  // ── 标签页切换 ──
  // ⚠️ 必须统一走 switchTab：曾经这里把切换逻辑 inline 复制了一份，
  //    结果漏了 usage 分支 —— 点「用量」页签只切了视图、从不加载内容，
  //    页面永远空白（轮询走的是"只更新数值"路径，骨架从未建立也救不回来）。
  //    两条路径各维护一份必然再次分叉，所以这里只准调 switchTab。
  $$('.tab').forEach((tab) => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  });
  // 侧栏待批徽标：点它进插件页，并让插件页自动打开第一条待批。
  document.querySelector('[data-pending-badge]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    try { sessionStorage.setItem('qa-plugin-pending-jump', '1'); } catch { /* 隐私模式：只少一次自动跳转 */ }
    switchTab('plugins');
  });
}

export { bindConsoleControls };
