import { $ } from '../core/dom.js';
import { openPluginDetail, closePluginDetail, forgetDetailHistory } from './plugin-navigation.js';
import { safeRenderIndex } from './plugin-refresh.js';
import { stopQrPoll } from './plugin-settings.js';
import { closeFiltersIfNarrow, applyFilterPanel } from './plugin-facets.js';
import { renderPane } from './plugin-tabs.js';

// 委托中没有动作按钮、也没有命中设置控件时，才进入目录导航。
function browsePluginCatalog(model, event, opener, closer, tagChip) {
  const { pluginFilter } = model;
  if (opener?.dataset?.pluginOpen && $('#plugins-page')) {
    if (opener.dataset.pendingJump) model.pendingJumpTarget = opener.dataset.pluginOpen;
    openPluginDetail(model, opener.dataset.pluginOpen);
    return;
  }
  if (closer?.dataset?.pluginClose && $('#plugins-page')) {
    closePluginDetail(model);
    return;
  }
  const pageBtn = event.target?.closest?.('[data-plugin-page]');
  if (pageBtn && $('#plugins-page')) {
    const totalPages = Math.max(1, Number(pageBtn.closest('.plugin-pagination')?.dataset.pages) || 1);
    const value = pageBtn.dataset.pluginPage;
    if (value === 'prev') pluginFilter.page = Math.max(1, (pluginFilter.page || 1) - 1);
    else if (value === 'next') pluginFilter.page = Math.min(totalPages, (pluginFilter.page || 1) + 1);
    else pluginFilter.page = Math.max(1, Number(value) || 1);
    safeRenderIndex(model);
    return;
  }
  if (tagChip && $('#plugins-page')) {
    const next = tagChip.dataset.pluginTag || '';
    pluginFilter.tag = pluginFilter.tag === next ? '' : next;
    // ⚠️ 必须**同时退出详情**：`renderIndex` 是先看 `pluginDetailId` 的，不清它的话
    // 这里只会把同一个详情页重画一遍 —— 筛选值确实写进去了，但页面纹丝不动，
    // 而且用户再点「← 返回目录」会发现目录莫名其妙处在筛选态（分面栏在详情里是藏着的，
    // 看不出什么时候设上的）。点标签的语义是"看这个标签下有什么"，那就得像参照那样回到列表。
    model.pluginDetailId = '';
    forgetDetailHistory();
    stopQrPoll();
    closeFiltersIfNarrow(model);
    safeRenderIndex(model);
    return;
  }

  // 页签（目录 / 已装 / 手动安装）与视图切换（卡片/列表）：不是"动作按钮"，各一条支路。
  // ⚠️ 它们必须留在 `if (!button)` 里：动作按钮要最先判（点卡里的「安装」不能被页签支路吃掉）。
  const paneTab = event.target?.closest?.('[data-plugin-pane]');
  if (paneTab && $('#plugins-page')) {
    model.pluginPane = paneTab.dataset.pluginPane || 'catalog';
    renderPane(model);
    return;
  }
  const viewBtn = event.target?.closest?.('[data-plugin-view]');
  if (viewBtn && $('#plugins-page')) {
    pluginFilter.view = viewBtn.dataset.pluginView === 'list' ? 'list' : 'grid';
    document.querySelectorAll('[data-plugin-view]').forEach((btn) => {
      btn.classList.toggle('is-on', btn.dataset.pluginView === pluginFilter.view);
    });
    safeRenderIndex(model);
    return;
  }
  // 窄屏的「筛选」按钮：展开/收起左侧分面栏（宽屏这个按钮是 display:none，点不到）
  const filtersBtn = event.target?.closest?.('[data-plugin-filters]');
  if (filtersBtn && $('#plugins-page')) {
    model.filtersOpen = !model.filtersOpen;
    applyFilterPanel(model);
    return;
  }
  const onlyBox = event.target?.closest?.('[data-plugin-only-installed]');
  if (onlyBox && $('#plugins-page')) {
    pluginFilter.onlyInstalled = !pluginFilter.onlyInstalled;
    closeFiltersIfNarrow(model);
    safeRenderIndex(model);
    return;
  }
  const hideRevoked = event.target?.closest?.('[data-plugin-hide-revoked]');
  if (hideRevoked && $('#plugins-page')) {
    pluginFilter.hideRevoked = !pluginFilter.hideRevoked;
    closeFiltersIfNarrow(model);
    safeRenderIndex(model);
    return;
  }
  const rangeBox = event.target?.closest?.('[data-plugin-range]');
  if (rangeBox && $('#plugins-page')) {
    // 再点一次当前范围 = 回到"全部"（与标签 chip 同一个手感）
    const next = rangeBox.dataset.pluginRange || 'all';
    pluginFilter.range = pluginFilter.range === next ? 'all' : next;
    closeFiltersIfNarrow(model);
    safeRenderIndex(model);
    return;
  }
  const catBox = event.target?.closest?.('[data-plugin-category]');
  if (catBox && $('#plugins-page')) {
    const next = catBox.dataset.pluginCategory || '';
    pluginFilter.category = pluginFilter.category === next ? '' : next;
    closeFiltersIfNarrow(model);
    safeRenderIndex(model);
    return;
  }
  const clearBox = event.target?.closest?.('[data-plugin-clear]');
  if (clearBox && $('#plugins-page')) {
    pluginFilter.tag = '';
    pluginFilter.category = '';
    pluginFilter.q = '';
    pluginFilter.onlyInstalled = false;
    pluginFilter.hideRevoked = false;
    pluginFilter.range = 'all';
    const search = $('#plugins-search');
    if (search) search.value = '';
    closeFiltersIfNarrow(model);
    safeRenderIndex(model);
    return;
  }
}

export { browsePluginCatalog };
