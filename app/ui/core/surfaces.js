// 主题面板、跳转框和移动抽屉共享一套打开、返回和焦点规则。
// 离场的视觉效果由 CSS 完成，交互状态同步结束，连续点按不等定时器。
let activeSurface = null;

function keepFocus(event) {
  const panel = event.currentTarget;
  if (event.key !== 'Tab' || activeSurface?.panel !== panel) return;
  const stops = [...panel.querySelectorAll('button:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]')]
    .filter(node => node.tabIndex >= 0 && node.getClientRects().length > 0);
  const first = stops[0];
  const last = stops.at(-1);
  if (!first || (event.shiftKey ? document.activeElement !== first : document.activeElement !== last)) return;
  event.preventDefault();
  (event.shiftKey ? last : first).focus({ preventScroll: true });
}

function presentSurface(panel, close, { mask, focus, opener } = {}) {
  if (activeSurface && activeSurface.panel !== panel) activeSurface.close();
  activeSurface = { panel, opener: opener || document.activeElement, mask, close };
  panel.removeAttribute('data-pulled');
  panel.addEventListener('keydown', keepFocus);
  panel.setAttribute('aria-modal', 'true');
  panel.inert = false;
  panel.classList.remove('hidden');
  mask?.classList.remove('hidden');
  (focus || panel.querySelector('button:not(:disabled)'))?.focus({ preventScroll: true });
}

function dismissSurface(panel) {
  if (!panel) return;
  panel.classList.add('hidden');
  panel.inert = true;
  panel.removeEventListener('keydown', keepFocus);
  if (activeSurface?.panel !== panel) return;
  const { mask, opener } = activeSurface;
  activeSurface = null;
  mask?.classList.add('hidden');
  if (opener?.isConnected && !opener.closest('[inert]') && opener !== document.body) {
    opener.focus({ preventScroll: true });
  }
}

// 仅从把手或标题拖动。正文保留浏览器的原生滚动和返回手势。
function bindSheetDrag(panel, close) {
  let drag = null;
  const stop = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const { distance, started } = drag;
    drag = null;
    panel.removeAttribute('data-dragging');
    panel.style.removeProperty('--pull');
    if (event.type === 'pointerup' && (distance > Math.min(100, panel.clientHeight / 4)
      || (distance > 36 && event.timeStamp - started < 200))) {
      panel.dataset.pulled = '1';
      close();
    }
  };
  panel.addEventListener('pointerdown', event => {
    if (drag || event.button !== 0 || !event.isPrimary || !window.matchMedia('(max-width: 900px)').matches) return;
    if (!event.target.closest('.aichan-sheet-grabber, .ac6-sheet-head, .aichan-pop-head')
      || event.target.closest('button, input, a')) return;
    // 阻止标题里的头像触发浏览器拖图，丢失指针捕获。
    event.preventDefault();
    panel.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, y: event.clientY, distance: 0, started: event.timeStamp };
  });
  panel.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    drag.distance = Math.max(0, event.clientY - drag.y);
    panel.dataset.dragging = '1';
    panel.style.setProperty('--pull', Math.min(165, drag.distance) + 'px');
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) panel.addEventListener(type, stop);
}

export { presentSurface, dismissSurface, bindSheetDrag };
