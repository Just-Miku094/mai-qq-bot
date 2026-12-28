import { stopQrPoll } from './plugin-settings.js';
import { renderPane } from './plugin-tabs.js';
import { safeRenderIndex } from './plugin-refresh.js';

/**
 * 打开详情。它是这个页面里唯一"钻进去"的导航，所以顺手压一条 history ——
 * 这样浏览器的「后退」（含鼠标侧键、右键菜单里的后退）能回到目录，而不是直接退出插件页。
 */
function openPluginDetail(model, id) {
  const next = String(id || '');
  if (!next) return;
  // 从详情里点“相关插件”会重建整个详情 DOM（扫码面板也一起消失）；先停掉旧轮询。
  stopQrPoll();
  model.pluginDetailId = next;
  // 详情只存在于目录面：从「已装」点进来时先切过去，否则点完看不到任何变化（用户反馈的第二个问题）
  if (model.pluginPane !== 'catalog') { model.pluginPane = 'catalog'; renderPane(model); }
  safeRenderIndex(model);
  // 从长列表底部点进来时，详情会停在它的中下部（Hero 与「返回目录」都在屏幕外）——
  // 那看起来就像"点了没反应"。打开即回到顶部。
  document.getElementById('plugins-page')?.scrollTo?.({ top: 0 });
  try {
    const history = window.history;
    // 已经在详情里（比如点了「相关插件」）就**替换**当前条目，不再压栈：
    // 否则 A→B 之后按一次「返回目录」只会退回 A 的详情，按钮文案与动作不符。
    if (history?.state && 'pluginDetail' in history.state) history.replaceState({ pluginDetail: next }, '');
    else history?.pushState?.({ pluginDetail: next }, '');
  } catch { /* 没有 history（单测桩）就只渲染 */ }
}

/** 关闭详情。UI 的「返回目录」也走 history.back()，让按钮与浏览器后退是同一个动作。 */
function closePluginDetail(model) {
  const st = typeof window !== 'undefined' ? window.history?.state : null;
  if (st && 'pluginDetail' in st) {
    // 栈顶是我们压的那条：退一步交给 popstate 收尾 —— 否则按钮和浏览器后退会各退一次。
    // 连点两下（或「返回目录」+ Esc 同时到）时 history.state 还没变，会连退两条 —— 第二条
    // 就退出控制台了。closingDetail 在 popstate 里复位。
    if (model.closingDetail) return;
    model.closingDetail = true;
    window.history.back();
    return;
  }
  model.pluginDetailId = '';
  stopQrPoll();
  safeRenderIndex(model);
}

/** 不走 history.back() 地清掉详情时，把当前 history 条目上的标记也抹掉 ——
 *  否则「返回目录」会退到上一次打开的那个插件（审查复现：开 A → 点标签 chip → 开 B → 返回，落在 A）。 */
function forgetDetailHistory() {
  try {
    if (typeof window !== 'undefined' && window.history?.state && 'pluginDetail' in window.history.state) {
      window.history.replaceState(null, '');
    }
  } catch { /* 没有 history 就只清界面 */ }
}

export { closePluginDetail, openPluginDetail, forgetDetailHistory };
