/** 本地资产写入在途（编辑/新增/收录保存）：期间到达的资产类 SSE 回声（asset-update /
 *  identity-pilot-update）一律跳过 —— 保存流程自己会用 finishAssetMutation 重拉收尾；
 *  不挡的话回声会再触发一次"清空+重拉"，表现为保存后整格重渲染两次、滚动被顶回顶部
 *  （2026-10-02 复审）。计数而非布尔：连续两次保存重叠时，先完成的一次不能把后一次的
 *  在途窗口提前清掉，否则后一次的回声漏进来照样双重重拉（2026-10-02 复审 P2）。 */
async function trackAssetWrite(fn, { state }) {
  state.assetWriteInFlight = (Number(state.assetWriteInFlight) || 0) + 1;
  try { return await fn(); } finally {
    state.assetWriteInFlight = Math.max(0, (Number(state.assetWriteInFlight) || 0) - 1);
  }
}

function refreshAfterMutation(overlay, { closeModelModal, loadIdentityFeaturePage, state, loadAssetObservatory }) {
  closeModelModal(overlay);
  if (state.tab === 'identity') {
    state.assetOverview = null;
    state.assetDetail = null;
    return loadIdentityFeaturePage();
  }
  // 不清空 overview/detail（清空会让页面先塌成"加载中…"、滚动位置被顶回顶部）；
  // 就地重拉后把手动滚动位置还原（与删图同一口径，2026-10-02 复审）。
  const scrollY = window.scrollY ?? 0;
  return loadAssetObservatory().finally(() => { window.scrollTo?.(0, scrollY); });
}

export { trackAssetWrite, refreshAfterMutation };
