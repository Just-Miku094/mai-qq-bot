import { api } from '../core/api.js';
import { loadRuntimeDiagnostics } from './runtime-diagnostics.js';
import { $, esc } from '../core/dom.js';

async function requestControlPanel({ setBoxError, state, renderControlHub }, { force = false } = {}) {
  const box = $('#control-page');
  if (!box) return;
  if ((!state.integrationStatus || force) && !box.__hubBuilt) {
    // 只有首次进入（还没有结构）才写占位；刷新时保留现有页面，避免"整页清空再重建"
    box.innerHTML = '<div class="empty-hint">正在检查服务…</div>';
  }
  try {
    const [integrations, update] = await Promise.all([
      api('/api/integrations/status'),
      api('/api/auto-update/status')
    ]);
    state.integrationStatus = integrations;
    state.autoUpdateStatus = update;
    if (state.tab === 'control') {
      renderControlHub(state.integrationStatus);
      void loadRuntimeDiagnostics();
    }
  } catch (error) {
    // 读取失败（部署重启期间很常见）会把结构换成错误提示，此时必须把 __hubBuilt 归零：
    // 否则下一次成功刷新只跑 updateControlHubFields，元素已不在 DOM，页面永远停在
    // 这句错误提示上（按钮也失效）——进度行同样会被吞掉。setBoxError 同时清 __renderedHtml。
    setBoxError(box, `<div class="empty-hint">服务状态读取失败：${esc(error.message)}</div>`);
  }
}

export { requestControlPanel };
