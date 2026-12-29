import { api } from '../core/api.js';
import { $, $$ } from '../core/dom.js';

function bindConsoleControls({ readState, resumePause, refreshStatus, bindPeekToggle, askForConfirmation, switchTab }) {
  $('#pause-btn').addEventListener('click', async () => {
    if (readState().paused) {
      await resumePause({ skipBacklog: false });
    } else {
      await api('/api/pause', { method: 'POST', body: JSON.stringify({ paused: true }) });
      refreshStatus();
    }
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

  $('#runtime-mode')?.addEventListener('change', async (event) => {
    const mode = event.target.value;
    if (
      mode === 'active'
      && !await askForConfirmation('确认旧实例已停用这些会话，或新实例使用不同 QQ 账号？启用时将跳过观察期间的积压消息。')
    ) {
      event.target.value = 'observe';
      return;
    }
    try {
      await api('/api/runtime', { method: 'POST',
        body: JSON.stringify({ mode, confirmExclusive: mode === 'active', skipBacklog: mode === 'active' }) });
    } catch (error) { alert(error.message); }
    await refreshStatus();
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
