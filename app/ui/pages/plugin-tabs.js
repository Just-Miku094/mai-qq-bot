import { $ } from '../core/dom.js';

/** 切页签（目录 / 已装 / 手动安装）：三个面都在 DOM 里，只切显隐 —— 切换不重排、状态不丢。 */
function renderPane(model) {
  document.querySelectorAll('[data-plugin-pane]').forEach((tab) => {
    const on = tab.dataset.pluginPane === model.pluginPane;
    tab.classList.toggle('is-on', on);
    // aria-selected 只属于 role=tab 的页签；「手动安装」里那个跳转按钮不是 tab
    if (tab.getAttribute('role') === 'tab') tab.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('[data-plugin-pane-body]').forEach((pane) => {
    const on = pane.dataset.pluginPaneBody === model.pluginPane;
    if (on) pane.removeAttribute('hidden');
    else pane.setAttribute('hidden', '');
  });
}

/**
 * 页签上的数字：目录有几条可装、已装几个。
 * 参照里这些数就写在分面/页签上（Obsidian 的左侧、HACS 的标签页都带数），它回答"点进去有没有东西"。
 */
function renderTabCounts(model, state) {
  const plugins = Array.isArray(state?.plugins) ? state.plugins : [];
  const installed = plugins.filter((item) => item.installed).length;
  // 页签上的数是**目录里的条目总数**（含已撤回那条）—— 与分面栏的「全部」同一个口径，
  // 两边不一致会让人以为数字错了（"可装几个"由卡片上的状态自己说）
  const catalogN = (model.lastIndex?.plugins || []).length;
  const catBox = $('#plugins-tab-catalog');
  if (catBox) catBox.textContent = catalogN ? String(catalogN) : '';
  const instBox = $('#plugins-tab-installed');
  if (instBox) instBox.textContent = installed ? String(installed) : '';
}

export { renderTabCounts, renderPane };
