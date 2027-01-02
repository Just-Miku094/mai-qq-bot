import { $, esc } from '../core/dom.js';

// ── 就绪度体检（傻瓜式引导的核心） ──

function paintSetupBanner({ onebotIssueText, state, resumePause }) {
  const banner = $('#banner');
  const s = state.status;
  let show = false;
  let html = '';
  // 预算保险丝已移除：原先这里有一个 pauseReason === 'budget' 的分支
  if (state.paused) {
    show = true;
    html = '机器人已暂停，不会处理任何消息。';
  } else if (s && !s.onebot?.connected && !s.onebot?.everConnected) {
    show = true;
    const why = onebotIssueText(s.onebot);
    html = `🔌 OneBot 还没连上：${why ? `${esc(why)}。` : ''}请确认外部协议服务已启动，且 WS/HTTP 地址正确。`;
  }
  const view = state.runtimeView;
  if (s && !view) {
    // 旧刷新脚本不会提供已核实的操作版本。
    $('#pause-btn').disabled = Boolean(state.paused || state.runtimeAction);
    const mode = $('#runtime-mode');
    if (mode) mode.disabled = Boolean(state.runtimeAction || mode.value !== 'active');
  }
  if (view?.warning || state.runtimeNotice || (view && !view.known)) {
    show = true;
    const description = view?.description || '当前状态未核实，请刷新核对。';
    const notice = [view?.warning, state.runtimeNotice, description].filter(Boolean).join(' ');
    html += ` <span role="status">${esc(notice)}</span>`;
  }
  if (s && (!view || (view.known && !view.version))) {
    show = true;
    html += ' 运行控制版本不可用，请刷新核对后再恢复或启用。';
  }
  banner.classList.toggle('hidden', !show);
  if (show && state.paused) {
    const blocked = Boolean(state.runtimeAction || !view?.version);
    html += ` <button class="btn btn-small" id="banner-resume-btn"${blocked ? ' disabled' : ''}>恢复</button>
      <button class="btn btn-small btn-danger" id="banner-resume-read-btn"${blocked || view?.recovery ? ' disabled' : ''}>恢复并标读当前可处理的未读</button>`;
  }
  banner.innerHTML = html;
  for (const id of ['banner-resume-btn', 'banner-resume-read-btn']) {
    const button = $('#' + id);
    if (button) button.addEventListener('click', () => {
      if (!button.disabled && $('#' + id) === button) resumePause({ skipBacklog: id === 'banner-resume-read-btn' });
    });
  }
  return true; // 让状态模块确认当前横幅能展示回执和中断进度。
}

export { paintSetupBanner };
