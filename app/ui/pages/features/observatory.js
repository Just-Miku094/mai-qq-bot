import { api } from '../../core/api.js';
import { $, $$, esc } from '../../core/dom.js';

function paintAssetObservatory({
  ASSET_KINDS, askForConfirmation, iconSvg, fmtTime, state, renderAssetSummary,
  renderStickerAssets, renderSlangAssets, renderSlangResearch, decideSlangResearch,
  openStickerBatchImport, runStickerBulkAction, openAssetEditor, deleteAsset,
  renderAssetObservatory, loadAssetObservatory
}) {
  const box = $('#asset-page');
  if (!box) return;
  const overview = state.assetOverview || {};
  const kind = state.assetKind || 'stickers';
  const slangStatus = state.assetSlangStatus || '';
  const slangResearchState = state.assetSlangResearchState || '';
  let content = '<div class="empty-hint">加载中…</div>';
  if (state.assetDetail) {
    if (kind === 'stickers') content = renderStickerAssets(state.assetDetail);
    if (kind === 'slang') content = renderSlangAssets(state.assetDetail);
    if (kind === 'slang-research') content = renderSlangResearch(state.assetDetail);
  }
  box.innerHTML = `
    <div class="asset-head">
      <div><h2>AI 资产观测</h2><span class="muted">更新于 ${overview.generatedAt ? esc(fmtTime(overview.generatedAt)) : '-'}</span></div>
      <button type="button" class="btn btn-small" id="asset-refresh" title="刷新当前资产" aria-label="刷新当前资产">${iconSvg('refresh', { size: 15 })}<span>刷新</span></button>
    </div>
    ${renderAssetSummary(overview)}
    <div class="asset-toolbar">
      <div class="asset-kinds">
        ${ASSET_KINDS.map(([value, label]) =>
          `<button type="button" class="${kind === value ? 'active' : ''}" data-asset-kind="${value}">${label}</button>`
        ).join('')}
      </div>
      <div class="asset-toolbar-actions">
        ${kind === 'stickers' ? '<button type="button" class="btn btn-small" id="asset-sticker-batch">批量导入并分析</button>' : ''}
        ${kind === 'stickers' ? `<button type="button" class="btn btn-small" id="asset-sticker-select-mode">${state.assetStickerSelectMode ? '退出多选' : '多选管理'}</button>` : ''}
        ${kind === 'slang-research'
          ? ''
          : '<button type="button" class="btn btn-small btn-primary" id="asset-add">＋ 新增</button>'}
        <div class="asset-search">
        <input type="search" id="asset-query" value="${esc(state.assetQuery)}" placeholder="搜索" aria-label="搜索资产" />
        ${kind === 'slang' ? `<select id="asset-slang-status">
          <option value="" ${slangStatus ? '' : 'selected'}>全部状态</option>
          <option value="confirmed" ${slangStatus === 'confirmed' ? 'selected' : ''}>已确认</option>
          <option value="candidate" ${slangStatus === 'candidate' ? 'selected' : ''}>候选</option>
          <option value="rejected" ${slangStatus === 'rejected' ? 'selected' : ''}>已拒绝</option>
        </select>` : ''}
        ${kind === 'slang-research' ? `<select id="asset-slang-research-state">
          <option value="" ${slangResearchState ? '' : 'selected'}>全部阶段</option>
          <option value="pending_research" ${slangResearchState === 'pending_research' ? 'selected' : ''}>待研究审批</option>
          <option value="research_queued,researching" ${slangResearchState === 'research_queued,researching' ? 'selected' : ''}>研究中</option>
          <option value="pending_admission" ${slangResearchState === 'pending_admission' ? 'selected' : ''}>待入库审批</option>
          <option value="admitted_candidate" ${slangResearchState === 'admitted_candidate' ? 'selected' : ''}>已加入候选</option>
          <option value="research_failed,research_interrupted" ${slangResearchState === 'research_failed,research_interrupted' ? 'selected' : ''}>失败或中断</option>
          <option value="research_rejected,admission_rejected" ${slangResearchState === 'research_rejected,admission_rejected' ? 'selected' : ''}>已拒绝</option>
        </select>` : ''}
        <button type="button" class="btn btn-small" id="asset-search-btn">搜索</button>
        </div>
      </div>
    </div>
    ${kind === 'stickers' && state.assetStickerSelectMode ? `<div class="sticker-bulk-toolbar"><label><input id="asset-sticker-select-all" type="checkbox" /> 全选当前列表</label><span id="asset-sticker-selected-count">已选 ${state.assetStickerSelectedIds.length} 项</span><button class="btn btn-small" id="asset-sticker-bulk-analyze" ${state.assetStickerSelectedIds.length ? '' : 'disabled'}>AI 分析并写入</button><button class="btn btn-small btn-danger" id="asset-sticker-bulk-delete" ${state.assetStickerSelectedIds.length ? '' : 'disabled'}>批量删除</button><progress id="asset-sticker-bulk-progress" max="1" value="0" hidden></progress><span id="asset-sticker-bulk-progress-text" aria-live="polite"></span></div>` : ''}
    <div id="asset-content">${content}</div>`;

  $$('#asset-page [data-asset-kind]').forEach((button) => {
    button.addEventListener('click', () => {
      state.assetKind = button.dataset.assetKind;
      state.assetQuery = '';
      state.assetSlangStatus = '';
      state.assetSlangResearchState = '';
      state.assetDetail = null;
      loadAssetObservatory();
    });
  });
  $('#asset-refresh')?.addEventListener('click', () =>
    loadAssetObservatory({ refreshStickers: kind === 'stickers' }));
  $('#asset-add')?.addEventListener('click', () => openAssetEditor(kind));
  $('#asset-sticker-batch')?.addEventListener('click', openStickerBatchImport);
  $('#asset-sticker-select-mode')?.addEventListener('click', () => {
    state.assetStickerSelectMode = !state.assetStickerSelectMode;
    state.assetStickerSelectedIds = [];
    renderAssetObservatory();
  });
  $('#asset-sticker-select-all')?.addEventListener('change', (event) => {
    state.assetStickerSelectedIds = event.target.checked
      ? (state.assetDetail?.entries || []).map((entry) => String(entry.id)) : [];
    renderAssetObservatory();
  });
  $$('#asset-content [data-sticker-select]').forEach((checkbox) => checkbox.addEventListener('change', () => {
    const id = String(checkbox.dataset.stickerSelect);
    const selected = new Set(state.assetStickerSelectedIds || []);
    if (checkbox.checked) selected.add(id); else selected.delete(id);
    state.assetStickerSelectedIds = [...selected];
    const count = $('#asset-sticker-selected-count');
    if (count) count.textContent = `已选 ${selected.size} 项`;
    $('#asset-sticker-bulk-analyze').disabled = selected.size === 0;
    $('#asset-sticker-bulk-delete').disabled = selected.size === 0;
    checkbox.closest('.asset-sticker')?.classList.toggle('selected', checkbox.checked);
  }));
  $('#asset-sticker-bulk-delete')?.addEventListener('click', async () => {
    const ids = [...state.assetStickerSelectedIds];
    if (ids.length && await askForConfirmation(`确定批量删除选中的 ${ids.length} 个表情包？此操作不可撤销。`)) {
      await runStickerBulkAction(ids, '删除中', async (id) => api(`/api/assets/stickers/${encodeURIComponent(id)}`, { method: 'DELETE', body: JSON.stringify({ confirm: true }) }));
    }
  });
  $('#asset-sticker-bulk-analyze')?.addEventListener('click', async () => {
    const ids = [...state.assetStickerSelectedIds];
    if (ids.length) await runStickerBulkAction(ids, 'AI 分析中', async (id) => {
      const result = await api('/api/assets/stickers/analyze', { method: 'POST', body: JSON.stringify({ stickerId: id }) });
      await api(`/api/assets/stickers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(result.metadata) });
    });
  });
  const search = () => {
    state.assetQuery = $('#asset-query')?.value || '';
    state.assetSlangStatus = $('#asset-slang-status')?.value || '';
    state.assetSlangResearchState = $('#asset-slang-research-state')?.value || '';
    loadAssetObservatory();
  };
  $('#asset-search-btn')?.addEventListener('click', search);
  $('#asset-query')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') search();
  });
  $('#asset-slang-status')?.addEventListener('change', search);
  $('#asset-slang-research-state')?.addEventListener('change', search);
  $$('#asset-content .slang-research-action').forEach((button) => {
    button.addEventListener('click', async () => {
      const entry = state.assetDetail?.discoveries?.find((item) =>
        item.id === button.dataset.id);
      if (!entry) return;
      button.disabled = true;
      try {
        await decideSlangResearch(entry, button.dataset.action);
      } catch (error) {
        alert(`操作失败：${error.message}`);
        button.disabled = false;
      }
    });
  });
  $$('#asset-content .asset-edit').forEach((button) => {
    button.addEventListener('click', () => {
      const entry = button.dataset.assetIndex !== undefined
        ? state.assetDetail?.entries?.[Number(button.dataset.assetIndex)]
        : state.assetDetail?.entries?.find((item) =>
            String(item.id ?? item.userId) === String(button.dataset.assetId));
      if (entry) openAssetEditor(kind, entry);
    });
  });
  $$('#asset-content .asset-delete').forEach((button) => {
    button.addEventListener('click', () => {
      const entry = button.dataset.assetIndex !== undefined
        ? state.assetDetail?.entries?.[Number(button.dataset.assetIndex)]
        : state.assetDetail?.entries?.find((item) =>
            String(item.id ?? item.userId) === String(button.dataset.assetId));
      if (entry) deleteAsset(kind, entry, button.closest('.asset-sticker'));
    });
  });
}

export { paintAssetObservatory };
