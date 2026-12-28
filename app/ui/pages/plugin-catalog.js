import { $, esc } from '../core/dom.js';
import { applyFilterPanel, renderFacets } from './plugin-facets.js';
import { indexChipHtml, indexWarnHtml, indexFootHtml, skippedLine } from './plugin-sources.js';
import { renderPluginDetail } from './plugin-detail.js';
import { hydratePluginSettings } from './plugin-settings.js';
import {
  compareVersion, sortMarketList, CAP_DETAILS, stateClass, itemName,
  monoHtml, avatarHtml, fmtCount, relativeTime
} from './plugin-format.js';
import { PLUGIN_PAGE_SIZE, pluginPaginationHtml } from './plugin-pagination.js';
import { iconSvg } from '../core/icons.js';

/**
 * 详情页要的那种"条目"：优先用索引里的（字段最全）；**不在索引里**（手工拷进去的、已下架的）
 * 就用手上的装机记录拼一个 —— 否则在「已装」里点一个目录里没有的插件，点了什么都不会发生。
 * 缺的字段（截图/分类/标签/体积）由详情页优雅降级。
 */
function detailItemFor(model, id) {
  const hit = (model.lastIndex?.plugins || []).find((item) => item.id === id);
  if (hit) return hit;
  const own = (model.lastState?.plugins || []).find((item) => item.id === id);
  if (!own?.installed) return null;
  const m = own.manifest || {};
  const ins = own.install || {};
  return {
    id,
    name: m.name || id,
    version: m.version || ins.version || '',
    description: m.description || '',
    capabilities: Array.isArray(m.capabilities) ? m.capabilities : [],
    sha256: ins.sha256 || '',
    source: ins.source || '本机',
    publisher: ins.publisher || '',
    author: ins.publisher || '',
    revoked: own.revoked || '',
    compatible: true,
    // 标记"这条不在目录里"：动作区那句「当前就是目录里的版本」在没有目录条目时是假话
    localOnly: true
  };
}

function renderIndex(model, index, installed) {
  const { pluginFilter } = model;
  const box = $('#plugins-index');
  if (!box) return;
  applyFilterPanel(model);
  model.lastIndex = index || { plugins: [], skipped: [], sources: [] };
  model.lastState = installed;
  const all = Array.isArray(index?.plugins) ? index.plugins : [];
  // 详情页优先：打开了某个插件就只看它（带"返回目录"）
  //
  // ⚠️ 这个判断必须在**用到 skipped 之前**就算出来（原来它写在下面、却在上面被模板引用，
  // 于是 `box.innerHTML = ...` 求值时撞 TDZ：ReferenceError，详情页一个字都渲染不出来，
  // 用户只看到"点了没反应"）。现在 detail 提前算。
  const detail = model.pluginDetailId ? detailItemFor(model, model.pluginDetailId) : null;
  const skipped = Array.isArray(index?.skipped) ? index.skipped : [];
  const srcBox = $('#plugins-sources');
  const warnBox = $('#plugins-index-warn');
  const toolsBox = box.closest('.plugin-main')?.querySelector('.plugin-toolbar');
  const layoutBox = box.closest('.plugin-layout');
  const facetsBox = $('#plugins-facets');
  // 索引侧的两块（顶部告警 / 底部落款）由同一个函数管：详情页里两块都要收起来，
  // 漏一块就会出现"打开插件详情，下面还挂着一行目录来源"的错位。
  const paintIndexNotes = (idx) => {
    // 详情页传 null 表示"收起目录相关的那两块"，但页头的索引状态要留着 ——
    // 它说明的是整页的数据从哪来，与"现在看的是列表还是详情"无关。
    const chipBox = $('#plugins-source-chip');
    if (chipBox) chipBox.textContent = indexChipHtml(idx || model.lastIndex);
    if (warnBox) {
      const warn = indexWarnHtml(idx);
      if (warn) { warnBox.innerHTML = warn; warnBox.removeAttribute('hidden'); }
      else { warnBox.innerHTML = ''; warnBox.setAttribute('hidden', ''); }
    }
    if (srcBox) srcBox.innerHTML = idx ? indexFootHtml(idx) : '';
  };
  if (detail) {
    // 详情占满主区时，工具栏与分面栏一起收起来：它们此刻点了不会有任何可见变化，
    // 留着反而像"筛选坏了"（分面还会高亮成已选中）
    if (facetsBox) facetsBox.hidden = true;
    // ⚠️ **只把分面栏藏起来是不够的**：它是网格的第一个子项，`display:none` 会让它离开网格流，
    // 于是主区落进**第一列**（190px 那一列）—— 详情页只有 190px 宽，里面两栏被算成 122px+0px，
    // 看上去就是"内容全挤一块"（2026-10-16 用户实测）。所以同时把网格切成单列。
    layoutBox?.classList.add('is-detail');
    if (toolsBox) toolsBox.hidden = true;
    paintIndexNotes(null);
    box.className = '';                       // 详情不是网格（否则内容宽度会被网格列裁窄）
    box.innerHTML = renderPluginDetail(detail, installed, skipped, model.lastIndex);
    // 设置面板的数据挂在装机记录里（schema 是 manifest 的一部分）：详情先渲染骨架，再异步填表单。
    const hydrating = Promise.resolve(hydratePluginSettings(detail.id));
    if (model.pendingJumpTarget === detail.id) {
      const targetId = model.pendingJumpTarget; model.pendingJumpTarget = '';
      void hydrating.then(() => { if (model.pluginDetailId === targetId) document.querySelector('.pd-approval-row.is-pending')?.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, () => {});
    }
    return;
  }
  if (facetsBox) facetsBox.hidden = false;
  layoutBox?.classList.remove('is-detail');
  if (toolsBox) toolsBox.hidden = false;
  box.className = `plugin-grid${pluginFilter.view === 'list' ? ' is-list' : ''}`;
  paintIndexNotes(index);
  renderFacets(model.pluginFilter, all, installed);

  const installedIds = new Set((installed?.plugins || []).filter((item) => item.installed).map((item) => item.id));
  const installedVersionOf = new Map((installed?.plugins || []).map((item) => [item.id, item.manifest?.version || item.install?.version || '']));
  const needle = pluginFilter.q.trim().toLowerCase();
  const filtered = all.filter((item) => {
    if (pluginFilter.range === 'installed' && !installedIds.has(item.id)) return false;
    if (pluginFilter.range === 'updatable') {
      const own = installedVersionOf.get(item.id);
      if (!own || item.compatible === false || item.revoked || compareVersion(item.version, own) <= 0) return false;
    }
    if (pluginFilter.category && item.category !== pluginFilter.category) return false;
    if (pluginFilter.tag && !(Array.isArray(item.tags) && item.tags.includes(pluginFilter.tag))) return false;
    if (pluginFilter.onlyInstalled && !installedIds.has(item.id)) return false;
    if (pluginFilter.hideRevoked && item.revoked) return false;
    if (!needle) return true;
    return [item.id, item.name, item.description, item.author, ...(item.tags || []), item.category]
      .some((field) => String(field || '').toLowerCase().includes(needle));
  });
  const list = sortMarketList(filtered, pluginFilter.sort);
  const filterKey = JSON.stringify([
    pluginFilter.q, pluginFilter.tag, pluginFilter.sort, pluginFilter.onlyInstalled,
    pluginFilter.view, pluginFilter.range, pluginFilter.category, pluginFilter.hideRevoked
  ]);
  if (pluginFilter.filterKey !== filterKey) {
    pluginFilter.filterKey = filterKey;
    pluginFilter.page = 1;
  }
  const totalPages = Math.max(1, Math.ceil(list.length / PLUGIN_PAGE_SIZE));
  const page = Math.min(Math.max(1, Number(pluginFilter.page) || 1), totalPages);
  pluginFilter.page = page;
  const pageList = list.slice((page - 1) * PLUGIN_PAGE_SIZE, page * PLUGIN_PAGE_SIZE);

  if (!all.length && !skipped.length) {
    box.className = '';
    // 三种"空"要分开说：还在读 / 读取失败 / 真的是空目录 —— 混成一句"没有条目"会让人以为索引没了
    box.innerHTML = index?.loading
      ? '<div class="plugin-empty">正在读取索引…（要拉第三方地址，慢的时候十几秒）</div>'
      : index?.failed
        ? `<div class="plugin-empty">索引这次没拉到：${esc(index.error || '网络原因')}。可以稍后再试，或用「手动安装」。</div>`
        : '<div class="plugin-empty">索引里暂时没有条目。</div>';
    return;
  }
  if (!list.length) {
    // 筛选没结果时也要把"被跳过的条目"列出来：排查"我上架了却不显示"时，那行信息正是要找的
    box.className = '';
    box.innerHTML = `<div class="plugin-empty">没有匹配的条目（索引里共 ${all.length} 条）${
      pluginFilter.q || pluginFilter.tag ? ' —— 换个词或清掉筛选' : ''}。</div>${skippedLine(skipped)}`;
    return;
  }
  const have = installedIds;
  box.innerHTML = pageList.map((item) => {
    const own = (installed?.plugins || []).find((row) => row.id === item.id);
    const isInstalled = have.has(item.id);
    let action = '';
    if (isInstalled) action = '<span class="plugin-state-text off"><i></i>已安装</span>';
    else if (item.revoked) action = '<span class="plugin-state-text failed"><i></i>已撤回</span>';
    else if (item.compatible === false) action = `<span class="plugin-state-text off" title="${esc(item.reason || '')}"><i></i>装不了</span>`;
    else action = `<button class="btn btn-small btn-primary" data-plugin-action="install" data-plugin-id="${esc(item.id)}">安装</button>`;
    // 装过的条目：状态只在这里说一次（"已启用"用 accent、只是装过用灰）
    if (isInstalled && own?.enabled) action = '<span class="plugin-state-text idle"><i></i>已启用</span>';
    const blocked = item.revoked
      ? `<div class="plugin-warn bad">已被撤回：${esc(item.revoked)}</div>`
      : (item.compatible === false
        ? `<div class="plugin-warn">装不了：${esc(item.reason || '与本机不兼容')}</div>`
        : '');
    // 卡片上只留**该让人停一下**的那两项权限（能看群消息 / 能代机器人发言）——
    // 其余（工具、联网、配置）是常态，退到详情页逐条说。这两项一旦不知道就晚了，所以破例留在卡片上。
    const risky = (Array.isArray(item.capabilities) ? item.capabilities : [])
      .filter((cap) => cap === 'observe' || cap === 'send');
    const marks = [
      item.category ? `<span class="plugin-tag">${esc(item.category)}</span>` : '',
      item.deprecated ? '<span class="plugin-tag is-warn">已弃用</span>' : '',
      // 能看群消息 = 暖色提醒；能代机器人发言 = 红（它以机器人的身份说话，这一条最该被看见）
      risky.map((cap) => `<span class="plugin-tag ${cap === 'send' ? 'is-danger' : 'is-warn'}" title="${
        esc(CAP_DETAILS[cap])}">${cap === 'observe' ? '能看群消息' : '能代发言'}</span>`).join('')
    ].filter(Boolean).join('');
    // data-plugin-open 挂在**整张卡**上：点说明、点图标都能进详情（委托里先判动作按钮，
    // 所以卡内的「安装」不会被这条抢先吃掉）
    return `
      <article class="plugin-card ${stateClass(item)}" data-plugin-open="${esc(item.id)}" tabindex="0" role="button" aria-label="查看 ${esc(itemName(item))} 详情">
        <div class="plugin-card-head">
          ${monoHtml(item, { off: Boolean(item.revoked) })}
          <div class="plugin-card-title">
            <span class="plugin-name">${esc(itemName(item))}</span>
            ${marks}
          </div>
          <span class="plugin-card-action">${action}</span>
        </div>
        <div class="plugin-card-desc">${esc(item.description)}</div>
        ${blocked}
        <div class="plugin-card-foot">
          ${item.author ? `<span class="pb-item">${avatarHtml(item.author)}${esc(item.author)}</span>` : ''}
          ${Number(item.downloads) > 0 ? `<span class="pb-item">${iconSvg('download', { size: 13 })}${fmtCount(item.downloads)}</span>` : ''}
          ${item.updatedAt ? `<span class="pb-item">${iconSvg('clock', { size: 13 })}${esc(relativeTime(item.updatedAt))}</span>` : ''}
        </div>
      </article>`;
  }).join('') + pluginPaginationHtml(page, totalPages, list.length) + skippedLine(skipped);
}

export { renderIndex };
