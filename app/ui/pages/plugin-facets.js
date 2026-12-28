import { $, esc } from '../core/dom.js';
import { compareVersion } from './plugin-format.js';

/**
 * 窄屏筛选面板的展开状态同步到 DOM（宽屏本来就没有这个面板，类名挂着也不影响）。
 * 单独一个函数是因为它要被两处调用：渲染时（页面重建后类名会丢，得重新挂）与点击时。
 */
function applyFilterPanel(model) {
  const layout = document.getElementById('plugins-page')?.querySelector('.plugin-layout') || null;
  if (layout) layout.classList.toggle('is-filters-open', model.filtersOpen);
  const btn = document.getElementById('plugins-page')?.querySelector('[data-plugin-filters]') || null;
  if (btn) {
    btn.classList.toggle('is-on', model.filtersOpen);
    btn.setAttribute('aria-expanded', model.filtersOpen ? 'true' : 'false');
  }
}

/** 窄屏下选完一项就把面板收起来 —— 否则结果被面板挡在下面，点了像没反应。 */
function closeFiltersIfNarrow(model) {
  if (!model.filtersOpen) return;
  if (!window.matchMedia?.('(max-width: 900px)')?.matches) return;
  model.filtersOpen = false;
  applyFilterPanel(model);
}

/**
 * 左侧分面栏（Obsidian 的版式核心）：范围 / 分类 / 标签 / 其他，**每项带数量**。
 * 数量让人在点之前就知道"这一类里有没有东西"，也把"标签 chip 墙"从横向一行变成了纵向一栏。
 */
function renderFacets(pluginFilter, all, installed) {
  const box = $('#plugins-facets');
  if (!box) return;
  const installedIds = new Set((installed?.plugins || []).filter((item) => item.installed).map((item) => item.id));
  const installedVersionOf = new Map((installed?.plugins || []).map((item) => [item.id, item.manifest?.version || item.install?.version || '']));
  const updatable = all.filter((item) => {
    const own = installedVersionOf.get(item.id);
    return own && item.compatible !== false && !item.revoked && compareVersion(item.version, own) > 0;
  }).length;
  const catCounts = new Map();
  const tagCounts = new Map();
  for (const item of all) {
    if (item.category) catCounts.set(item.category, (catCounts.get(item.category) || 0) + 1);
    for (const tag of Array.isArray(item.tags) ? item.tags : []) {
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      }
  }
  const group = (label, rows) => (rows.length
    ? `<div class="plugin-facet-group"><div class="plugin-facet-label">${esc(label)}</div>${
      rows.join('')}</div>`
    : '');
  const row = (label, count, { on = false, attr = '', title = '' } = {}) => `<button type="button" class="plugin-facet${
    on ? ' is-on' : ''}" ${attr}${title ? ` title="${esc(title)}"` : ''}>${esc(label)}${
    count === null ? '' : `<span class="plugin-facet-n">${count}</span>`}</button>`;
  const range = [
    row('全部', all.length, { on: pluginFilter.range === 'all', attr: 'data-plugin-range="all"' }),
    row('已装', installedIds.size, { on: pluginFilter.range === 'installed', attr: 'data-plugin-range="installed"' }),
    row('有更新', updatable, { on: pluginFilter.range === 'updatable', attr: 'data-plugin-range="updatable"' })
  ];
  const cats = [...catCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, n]) => row(name, n, { on: pluginFilter.category === name, attr: `data-plugin-category="${esc(name)}"` }));
  const tags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, n]) => row(name, n, { on: pluginFilter.tag === name, attr: `data-plugin-tag="${esc(name)}"` }));
  const other = [
    row('只看已装', null, { on: pluginFilter.onlyInstalled, attr: 'data-plugin-only-installed="1"' }),
    row('隐藏已撤回', null, { on: pluginFilter.hideRevoked, attr: 'data-plugin-hide-revoked="1"' })
  ];
  const clear = (pluginFilter.tag || pluginFilter.q || pluginFilter.onlyInstalled || pluginFilter.range !== 'all' || pluginFilter.category || pluginFilter.hideRevoked)
    ? `<button type="button" class="plugin-facet plugin-facet-clear" data-plugin-clear="1">清除筛选</button>` : '';
  // 四组全在左栏里（照 Obsidian 的分面栏：范围 / 分类 / 标签 / 其他）。
  // 标签原来单独横铺在卡片**上方**（`#plugins-tags`），占了整行、看起来像一条没放好的提示 ——
  // 2026-10-17 用户指出"标签放在插件上面很难看"。参照里没有把标签横着铺在列表上方的：
  // 筛选属于侧栏，列表只放条目本身。
  box.innerHTML = group('范围', range) + group('分类', cats) + group('标签', tags) + group('其他', other) + clear;
}

export { applyFilterPanel, renderFacets, closeFiltersIfNarrow };
