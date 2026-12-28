import { stopQrPoll } from './plugin-settings.js';
import { renderPane } from './plugin-tabs.js';
import { safeRenderIndex } from './plugin-refresh.js';
import { $ } from '../core/dom.js';
import { closePluginDetail, openPluginDetail } from './plugin-navigation.js';
import { createPluginClickHandler } from './plugin-actions.js';

// 以下监听器随静态容器和 window 存续。写操作沿用第一次绑定时的文件选择回调。
function bindPluginDelegates(model, refreshPlugins, setPickedFile) {
  // 浏览器后退（含鼠标侧键 / 右键菜单后退）：回到目录，而不是退出插件页。
  // 绑在 window 上，所以用一次性旗标 —— bindPluginsSection 每次进页都会跑。
  // 单测的 window 桩可能没有 addEventListener（render-test 就是），所以先看它是不是函数
  if (!model.popstateBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    model.popstateBound = true;
    window.addEventListener('popstate', (event) => {
      // 插件页没在前台时不要处理：详情压过一条 history 之后切到别的页签，
      // 用户按后退时这个处理器会把状态改回目录（界面毫无变化），却白白吃掉一步历史。
      const pluginView = document.getElementById('view-plugins');
      if (!pluginView || !pluginView.classList.contains('active')) return;          // 页面被重建掉了就没什么可恢复的
      const next = String(event.state?.pluginDetail || '');
      model.closingDetail = false;
      model.pluginDetailId = next;
      stopQrPoll();
      // 回到目录时也要把面切回目录：用户可能是在详情里点了「已装/发布」页签再按后退的，
      // 不切的话 renderIndex 会渲染进那个 hidden 的容器里 —— 界面毫无变化，再按一次就退出控制台了
      if (model.pluginPane !== 'catalog') { model.pluginPane = 'catalog'; renderPane(model); }
      safeRenderIndex(model);
    });
  }

  if (model.delegationBound) return;
  model.delegationBound = true;

  // 图标加载失败（404 / 被墙 / 不是图片）→ 回落到首字母。`error` 不冒泡，只能用捕获阶段。
  $('#plugins-page')?.addEventListener('error', (event) => {
    const img = event.target;
    if (!img || img.tagName !== 'IMG' || !img.closest?.('.plugin-mono')) return;
    const label = img.getAttribute('data-fallback') || '?';
    img.replaceWith(document.createTextNode(label));
  }, true);

  // 键盘：卡片/行是 role=button + tabindex=0，也要能按 Enter/Space 打开。
  // ⚠️ 必须和 click 委托一起放在 delegationBound 守卫**之后**：#plugins-page 是静态容器，
  // 每进一次插件页 bindPluginsSection 都会跑，绑在守卫前会一条条叠加 —— 按一次 Enter 打开 N 次、
  // 压 N 条 history，于是「返回目录」要连点 N 次才回得去（2026-10-17 审查抓到）。
  $('#plugins-page')?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && model.pluginDetailId) { event.preventDefault(); closePluginDetail(model); return; }
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (event.repeat) return;                                    // 按住不放不重复触发
    const target = event.target;
    if (target?.closest?.('[data-plugin-action]')) return;      // 动作按钮自己会处理 Enter
    if (target?.closest?.('[data-plugin-close]')) return;       // 关闭按钮同理
    const opener = target?.closest?.('[data-plugin-open]');
    if (!opener?.dataset?.pluginOpen || !$('#plugins-page')) return;
    event.preventDefault();
    openPluginDetail(model, opener.dataset.pluginOpen);
  });
  $('#plugins-page')?.addEventListener('click', createPluginClickHandler(model, refreshPlugins, setPickedFile));
}

export { bindPluginDelegates };
