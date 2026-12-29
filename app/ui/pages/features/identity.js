import { $, $$, esc } from '../../core/dom.js';

function bindProfileRows(rootSelector, kind, entries, { openAssetEditor, deleteAsset }) {
  const root = $(rootSelector);
  if (!root) return;
  $$('.asset-edit', root).forEach((button) => {
    button.addEventListener('click', () => {
      const entry = button.dataset.assetIndex !== undefined
        ? entries[Number(button.dataset.assetIndex)]
        : entries.find((item) =>
            String(item.id ?? item.userId) === String(button.dataset.assetId));
      if (entry) openAssetEditor(kind, entry);
    });
  });
  $$('.asset-delete', root).forEach((button) => {
    button.addEventListener('click', () => {
      const entry = button.dataset.assetIndex !== undefined
        ? entries[Number(button.dataset.assetIndex)]
        : entries.find((item) =>
            String(item.id ?? item.userId) === String(button.dataset.assetId));
      if (entry) deleteAsset(kind, entry, button.closest('.asset-sticker'));
    });
  });
}

function paintIdentityPage(status, identities, memories, options, {
  loadIdentityFeaturePage, setHtmlIfChanged, iconSvg, fmtTime, fmtTok, state,
  renderIdentityAssets, renderMemoryAssets, openAssetEditor, bindFeatureAssetActions
}) {
  const box = $('#identity-page');
  if (!box) return;
  const query = state.identityFeatureQuery || '';
  const __html = `
    <div class="asset-head">
      <div><h2>人物统一印象</h2><span class="muted" id="identity-feature-state">${status.active ? `运行中 · 最近索引 ${status.lastIndexedAt ? esc(fmtTime(status.lastIndexedAt)) : '-'}` : status.enabled ? `启动失败${status.error ? `：${esc(status.error)}` : ''}` : '当前已停用'}</span></div>
      <button type="button" class="btn btn-small" id="identity-feature-refresh" title="刷新人物与旧印象" aria-label="刷新人物与旧印象">${iconSvg('refresh', { size: 15 })}<span>刷新</span></button>
    </div>
    <div class="asset-summary">
      <div class="asset-summary-item"><span>统一人物</span><strong>${fmtTok(status.people)}</strong><small>按 QQ 号跨会话聚合</small></div>
      <div class="asset-summary-item"><span>身份别名</span><strong>${fmtTok(status.aliases)}</strong><small>${fmtTok(status.sources)} 个会话来源</small></div>
      <div class="asset-summary-item"><span>旧印象</span><strong>${fmtTok(status.legacyMemories)}</strong><small>来自现有记忆文件</small></div>
      <div class="asset-summary-item"><span>好友</span><strong>${fmtTok(status.friends)}</strong><small>当前好友关系快照</small></div>
    </div>
    <div class="asset-toolbar">
      <div>
        <strong>统一人物与旧印象</strong>
        <div class="hint">统一人物记录和原始旧印象分别维护，模型只按当前会话权限读取。</div>
      </div>
      <div class="asset-toolbar-actions">
        <button type="button" class="btn btn-small" id="identity-add-person">＋ 人物</button>
        <button type="button" class="btn btn-small" id="identity-add-memory">＋ 旧印象</button>
        <div class="asset-search">
          <input type="search" id="identity-feature-query" value="${esc(query)}" placeholder="搜索人物或印象" aria-label="搜索人物或印象" />
          <button type="button" class="btn btn-small" id="identity-feature-search">搜索</button>
        </div>
      </div>
    </div>
    <section class="settings-card">
      <h3>统一人物</h3>
      <div id="identity-feature-people">${renderIdentityAssets(identities)}</div>
    </section>
    <section class="settings-card">
      <h3>旧印象</h3>
      <div id="identity-feature-memories">${renderMemoryAssets(memories)}</div>
    </section>`;
  if (!setHtmlIfChanged(box, __html, options)) return;

  $('#identity-feature-refresh')?.addEventListener('click', () => loadIdentityFeaturePage());
  const search = () => {
    state.identityFeatureQuery = $('#identity-feature-query')?.value || '';
    // force：搜索框此刻正拿着焦点，不 force 的话这次"用户自己点的搜索"会被焦点守卫挡掉，
    // 结果还是上一批（2026-10-04 复审 P1）
    loadIdentityFeaturePage({ force: true });
  };
  $('#identity-feature-search')?.addEventListener('click', search);
  $('#identity-feature-query')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') search();
  });
  $('#identity-add-person')?.addEventListener('click', () => openAssetEditor('identities'));
  $('#identity-add-memory')?.addEventListener('click', () => openAssetEditor('memory'));
  bindFeatureAssetActions(
    '#identity-feature-people',
    'identities',
    identities.entries || []
  );
  bindFeatureAssetActions(
    '#identity-feature-memories',
    'memory',
    memories.entries || []
  );
}

export { bindProfileRows, paintIdentityPage };
