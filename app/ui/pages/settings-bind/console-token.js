'use strict';

function bindConsoleTokenChange({ api, bindPeekToggle, $, state }) {
  $('#change-console-token-btn')?.addEventListener('click', async () => {
    const button = $('#change-console-token-btn');
    const result = $('#console-token-result');
    const currentToken = $('#cfg-console-token-current')?.value || '';
    const newToken = ($('#cfg-console-token-new')?.value || '').trim();
    const confirmToken = ($('#cfg-console-token-confirm')?.value || '').trim();
    if (newToken !== confirmToken) {
      result.textContent = '两次输入的新 Token 不一致';
      return;
    }
    button.disabled = true;
    result.textContent = '更新中…';
    try {
      const response = await api('/api/console-token', {
        method: 'POST',
        body: JSON.stringify({ currentToken, newToken, confirmToken })
      });
      for (const id of ['#cfg-console-token-current', '#cfg-console-token-new', '#cfg-console-token-confirm']) {
        const input = $(id);
        if (input) input.value = '';
      }
      if (state.config?.server) state.config.server.hasToken = true;
      result.textContent = response.accessFileUpdated === false
        ? 'Token 已更新；服务器凭据提示文件更新失败，请使用 manage.sh token 查看。'
        : 'Token 已更新，当前浏览器已自动使用新 Token。';
    } catch (error) {
      result.textContent = `更新失败：${error.message}`;
    } finally {
      button.disabled = false;
    }
  });

  // 控制台 Token 这三格是"正在输入"的（没有已保存的明文可回读）→ 只做本地明文开关
  for (const field of ['current', 'new', 'confirm']) {
    bindPeekToggle(`cfg-console-token-${field}-peek`, `cfg-console-token-${field}`);
  }
}

export { bindConsoleTokenChange };
