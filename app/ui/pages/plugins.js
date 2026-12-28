// 插件页（左侧顶层「插件」）：目录 / 已装 / 手动安装三个面 + 左侧分面栏。
//
// **它不是一个设置分区**（2026-10-16 从「设置 → 插件」搬出来）：
//   · 动作点了就生效（装/卸/启停会起停子进程、重排工具表），没有"保存设置"这一步；
//   · 放进设置里时框架会给每个分区追加一条 sticky 保存条，于是得写一句"不用点下面那个按钮"
//     去解释它 —— 用文案解释布局矛盾，是布局错了的信号。
// 因此这里也**不参与** saveConfig 的键收集（越界检查见 render-test 的"保存分支"用例）。
// 版式照参照（Obsidian 的社区插件目录、VS Code 市场、Raycast 商店，都是暗色、都在应用内）量着做：
//   · **市场就是这一页**：三个面用页签切换（目录 / 已装 / 手动安装），目录是默认面 ——
//     原来"已装台账"压在目录上面，等于让人先看管理再看市场，两样都不像；
//   · **左侧分面栏**（Obsidian 的左边就是它）：范围（全部/已装/有更新）、分类、标签，**都带数量**；
//   · 主区顶部一条工具栏：搜索 + 列表/卡片切换 + 排序（Obsidian 也有列表/卡片两档）；
//   · 卡片按参照**压扁**：图标 + 名字 + 两行说明，说明与名字 15/13.5px（参照是 16/16），
//     不再有一整条页脚；状态与风险标记留在卡面，动作跟在名字后面。

import { pluginCapabilityText } from './plugin-format.js';
import { pluginPageHtml } from './plugin-shell.js';
import { createPluginRefresh } from './plugin-refresh.js';
import { bindPluginControls } from './plugin-controls.js';
import { bindPluginDelegates } from './plugin-bindings.js';
import { $ } from '../core/dom.js';
import { stopQrPoll } from './plugin-settings.js';
import { forgetDetailHistory } from './plugin-navigation.js';
import { loadPendingBanner } from './plugin-pending.js';

const capText = (caps) => pluginCapabilityText(caps);

function renderPluginsPage() {
  return pluginPageHtml();
}

// 一个页面实例只持有一份状态。重新绘制骨架时仅按 loadPluginsPage 的顺序清理临时项。
const pluginPageModel = {
  pluginFilter: { q: '', tag: '', sort: 'updated', onlyInstalled: false, view: 'grid', range: 'all', page: 1, filterKey: '' },
  pluginPane: 'catalog',
  pluginDetailId: '',
  pendingJumpTarget: '', // 等对应插件的待批区加载后再滚动
  filtersOpen: false, // 仅窄屏需要展开
  pendingPluginFile: null,
  lastIndex: { plugins: [], skipped: [], sources: [] },
  lastState: null,
  statusTimer: null,
  delegationBound: false,
  popstateBound: false,
  closingDetail: false // 已请求后退，等待前台 popstate
};

const refreshPlugins = createPluginRefresh(pluginPageModel);

function bindPluginsSection() {
  const setPickedFile = bindPluginControls(pluginPageModel, refreshPlugins);
  bindPluginDelegates(pluginPageModel, refreshPlugins, setPickedFile);
}

/**
 * 进插件页：骨架不在就重建 + 绑控件，然后拉一次数据把三块填上。
 *
 * `pluginDetailId` 在进页时清掉：它是模块级状态，不清的话"上次打开过某个插件、切走再回来"
 * 会直接落进那个详情页 —— 看起来像卡住了（何况插件可能已经被卸载/撤回）。
 */
async function loadPluginsPage({ force = false } = {}) {
  const page = $('#plugins-page');
  if (!page) return null;
  // 哨兵用真实存在的骨架锚点：原来写的是 #plugins-stats（那个元素第五版已经删了），
  // 条件恒真 = 每次进页都整页重建 —— 行为上没错，但那是个假守卫（改了 id 没改引用）。
  if (force || !page.querySelector('#plugins-head')) {
    // 页面整页重建会连同扫码面板一起销毁：旧的轮询定时器必须停，否则会在后台
    // 对着已经不存在的 DOM 每 3 秒打一次插件接口。
    stopQrPoll();
    pluginPageModel.pluginDetailId = '';
    forgetDetailHistory();
    pluginPageModel.pendingPluginFile = null;
    page.innerHTML = renderPluginsPage();
    bindPluginsSection();
    // 视图按钮的初始态跟着 pluginFilter.view（列表/卡片是用户偏好，切走再回来保留）
    document.querySelectorAll('[data-plugin-view]').forEach((btn) => {
      btn.classList.toggle('is-on', btn.dataset.pluginView === pluginPageModel.pluginFilter.view);
    });
  }
  void loadPendingBanner();
  return refreshPlugins();
}

export { renderPluginsPage, loadPluginsPage, refreshPlugins, bindPluginsSection, capText };
