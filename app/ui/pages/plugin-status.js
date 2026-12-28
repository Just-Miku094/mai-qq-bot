import { $, esc } from '../core/dom.js';
import { iconSvg } from '../core/icons.js';

const statusText = () => $('#plugins-status');

/**
 * 插件页底部状态条：把"正在安装 / 已安装 / 失败"做成跟主题一致的状态胶囊。
 * busy 显示转圈；success/error 用主题色描边与图标；普通提示用灰点。
 * 非 busy 状态会定时收起，避免操作完成后一直挂着一条陈旧提示。
 */
function setStatus(model, text, { tone = '', busy = false } = {}) {
  const node = statusText();
  if (!node) return;
  if (model.statusTimer) { clearTimeout(model.statusTimer); model.statusTimer = null; }
  if (!text) {
    node.className = 'gm-status plugins-status-bar';
    node.innerHTML = '';
    return;
  }
  node.className = `gm-status plugins-status-bar${busy ? ' is-busy' : (tone ? ` is-${tone}` : ' is-info')}`;
  const icon = busy
    ? '<span class="loading-spinner" aria-hidden="true"></span>'
    : tone === 'success'
      ? iconSvg('check', { size: 14, cls: 'plugin-status-ico' })
      : tone === 'error'
        ? iconSvg('alert', { size: 14, cls: 'plugin-status-ico' })
        : '<i class="plugin-status-dot" aria-hidden="true"></i>';
  node.innerHTML = `${icon}<span class="plugin-status-text">${esc(text)}</span>`;
  node.setAttribute('role', 'status');
  node.setAttribute('aria-live', 'polite');
  if (!busy) {
    const ms = tone === 'error' ? 15000 : (tone === 'success' ? 10000 : 8000);
    model.statusTimer = setTimeout(() => {
      if (statusText() !== node) return;
      node.className = 'gm-status plugins-status-bar';
      node.innerHTML = '';
      model.statusTimer = null;
    }, ms);
  }
}

export { setStatus };
