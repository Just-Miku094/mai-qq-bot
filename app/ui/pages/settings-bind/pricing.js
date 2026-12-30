'use strict';

function bindCostAndPriceControls({
  api, $, $$, mulOf, state, saveConfig, openBlocklistModal, openPriceDialog, addChannelFeed,
  onChannelFeedAction, openBatchPriceModal, refreshModelPriceCard, renderChannelFeeds,
  renderPriceFeedStatus, runChannelProbe
}) {
  // ── 屏蔽名单 ──
  $('#blocklist-btn')?.addEventListener('click', () => openBlocklistModal());

  // ── 成本核算：价格卡片随模型/开关变化 ──
  const useOfficialBox = $('#cfg-useofficialprice');
  if (useOfficialBox) useOfficialBox.addEventListener('change', () => {
    // 开关一变，当前模型的可用单价来源就变了，重刷卡片
    refreshModelPriceCard();
  });
  // #cfg-model 是 hidden input（模型只能从选择器里改，选完 loadSettings() 重渲染 → 这里会重跑），
  // 所以不挂 input 监听 —— 挂在 hidden input 上的 input 事件永远不会触发（2026-10-01 审查）。
  refreshModelPriceCard();

  // 批量自定义价格编辑
  $('#batch-price-btn')?.addEventListener('click', () => openBatchPriceModal());
  // 给"当前模型"定价（渠道价/自定义价，覆盖官方价）
  $('#pc-price-btn')?.addEventListener('click', () => openPriceDialog({
    model: String($('#cfg-model')?.value || state.config?.api?.model || '').trim(),
    vendor: state.modelPrices?.currentVendor || ''
  }));

  // ── 从渠道自动拉价（探测）+ 渠道价目表管理 ──
  renderChannelFeeds();
  $('#probe-btn')?.addEventListener('click', runChannelProbe);
  $('#channel-feed-add')?.addEventListener('click', addChannelFeed);
  $('#channel-feeds')?.addEventListener('click', onChannelFeedAction);

  // ── 成本口径三选一：只让被选中的那一项可填 ──
  const syncCostModeInputs = () => {
    const picked = $('input[name="cost-mode"]:checked')?.value || 'official';
    const mult = $('#cfg-cost-multiplier');
    const monthly = $('#cfg-cost-monthly');
    if (mult) mult.disabled = picked !== 'multiplier';
    if (monthly) monthly.disabled = picked !== 'subscription';
    const status = $('#cost-mode-status');
    if (status) {
      status.textContent = picked === 'multiplier'
        ? `官方价 ×${mulOf(mult?.value)} = 你的渠道价（按实付口径显示）`
        : picked === 'subscription'
          ? `按 ¥${Number(monthly?.value) || 0}/月 固定支出显示，不再按 token 算`
          : '按内置官方价格表估算：数字是估算，不是你的账单';
    }
  };
  $$('input[name="cost-mode"]').forEach((el) => el.addEventListener('change', syncCostModeInputs));
  ['#cfg-cost-multiplier', '#cfg-cost-monthly'].forEach((sel) => $(sel)?.addEventListener('input', syncCostModeInputs));
  syncCostModeInputs();

  // ── 远程价格表：状态展示 + 立即拉取 ──
  renderPriceFeedStatus();
  $('#price-feed-refresh-btn')?.addEventListener('click', async () => {
    const statusEl = $('#price-feed-status');
    // URL 改了还没保存就先拉会拉到旧地址 —— 先顺手保存配置再拉
    const owner = state.settingsScope();
    try {
      if (!owner.accept(await owner.start(saveConfig({ quiet: true })))) return;
    } catch (e) {
      if (owner.current() && statusEl) statusEl.textContent = e.message;
      return;
    }
    if (statusEl) statusEl.textContent = '正在拉取…';
    try {
      const r = await api('/api/model-prices/refresh', { method: 'POST', body: '{}' });
      if (!owner.current()) return;
      // 合并而不是整体替换：响应里没有的字段（渠道价目表状态等）必须留住，
      // 否则这一下会把渠道价、别名、渠道价目表清单全部抹掉，卡片当场显示错价。
      state.modelPrices = {
        ...(state.modelPrices || {}),
        prices: r.prices,
        current: r.current,
        remote: r.remote,
        currentVendor: r.currentVendor ?? state.modelPrices?.currentVendor,
        currentDetail: r.currentDetail ?? state.modelPrices?.currentDetail,
        aliases: r.aliases ?? state.modelPrices?.aliases,
        channelFeeds: r.channelFeeds ?? state.modelPrices?.channelFeeds
      };
      renderPriceFeedStatus();
      refreshModelPriceCard();   // 价格可能变了，当前模型卡片跟着刷
    } catch (e) {
      if (owner.current() && statusEl) statusEl.textContent = `拉取失败：${e.message}`;
    }
  });
}

export { bindCostAndPriceControls };
