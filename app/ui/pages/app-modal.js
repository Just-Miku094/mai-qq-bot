import { esc } from '../core/dom.js';


// ── 模型选择/添加/删除 模态框 ──
/**
 * 关弹窗。先加 `.closing` 播退场（150ms：整层淡出 + 卡片微收 + 糊一下），再摘节点。
 * 为什么需要兜底计时器：`.closing` 只是个"变透明"的类，万一过渡没跑（用户开了"关闭全部动效"、
 * 或者浏览器不支持 `@starting-style` 那套），节点会一直挂在页面上 —— 那是"关不掉的弹窗"，
 * 比没有动画严重得多。所以 220ms 后无条件摘掉，且只摘一次。
 */
function dismissModelOverlay(overlay) {
  if (!overlay || overlay.dataset.closing === '1') return;
  overlay.dataset.closing = '1';
  overlay.classList.add('closing');
  const done = () => { if (overlay.isConnected) overlay.remove(); };
  overlay.addEventListener('transitionend', (e) => { if (e.target === overlay) done(); });
  setTimeout(done, 220);
}

/**
 * 弹窗外壳。
 * 主体方向判定：body **以 `<div class="model-modal-left"` 开头**才加 .row（横向），
 * 其余一律纵向堆叠。
 * ⚠️ 曾经只要 body 里"包含" model-modal-left 就加 row —— 但复合结构的弹窗
 *    （顶部工具栏 + 中部双栏 + 底部提示，如批量价格编辑、模型添加）需要的是
 *    外层纵向、双栏在 .ma-body 内部横向。误判成 row 后，工具栏与提示文
 *    两个 flex 项把宽度吃光，.ma-body（flex:1, basis 0）被挤成 0 宽，
 *    整个内容区隐形（2026-09-05 批量价格弹窗"空白"事故）。
 */

function buildModelOverlay(head, body, foot, danger, { closeModelModal }) {
  const overlay = document.createElement('div');
  overlay.className = 'model-modal-overlay';
  overlay.innerHTML = `
    <div class="model-modal ${danger ? 'danger' : ''}">
      <div class="model-modal-head">
        <span>${esc(head)}</span>
        <button class="model-modal-close">×</button>
      </div>
      <div class="model-modal-body${/^\s*<div class="model-modal-left"/.test(String(body)) ? ' row' : ''}">${body}</div>
      ${foot ? `<div class="model-modal-foot">${foot}</div>` : ''}
    </div>`;
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModelModal(overlay);
  });
  overlay.querySelector('.model-modal-close').addEventListener('click', () => closeModelModal(overlay));
  return overlay;
}

export { dismissModelOverlay, buildModelOverlay };
