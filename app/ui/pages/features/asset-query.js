import { api } from '../../core/api.js';
import { $ } from '../../core/dom.js';

function beginAssetLoad(state) {
  const box = $('#asset-page');
  if (!box) return;
  const requestId = ++state.assetLoadSeq;
  const kind = state.assetKind;
  const assetQuery = state.assetQuery;
  const slangStatus = state.assetSlangStatus;
  const slangResearchState = state.assetSlangResearchState;
  if (!state.assetOverview) box.innerHTML = '<div class="empty-hint">加载中…</div>';
  return { box, requestId, kind, assetQuery, slangStatus, slangResearchState };
}

function requestAssetDetail(kind, query, slangStatus, slangResearchState, refreshStickers) {
  if (kind === 'stickers') {
    return { request: api(
      `/api/assets/stickers?limit=200&query=${query}${refreshStickers ? '&refresh=1' : ''}`
    ) };
  } else if (kind === 'slang') {
    return { request: api(
      `/api/assets/slang?limit=500&query=${query}&status=${encodeURIComponent(slangStatus || '')}`
    ) };
  } else if (kind === 'slang-research') {
    return { request: api(
      `/api/slang-pilot/discoveries?limit=500&query=${query}&state=${encodeURIComponent(slangResearchState || '')}`
    ).catch((error) => ({
      disabled: true,
      error: error.message,
      discoveries: []
    })) };
  }
}

function showAssetDetail(state, load, overview, chats, detail, renderAssetObservatory) {
  const { requestId, kind, assetQuery, slangStatus, slangResearchState } = load;
  if (
    state.tab !== 'assets'
    || requestId !== state.assetLoadSeq
    || kind !== state.assetKind
    || assetQuery !== state.assetQuery
    || slangStatus !== state.assetSlangStatus
    || slangResearchState !== state.assetSlangResearchState
  ) return;
  state.assetOverview = overview;
  if (chats.chats?.length) state.chats = chats.chats;
  state.assetDetail = detail;
  renderAssetObservatory();
}

export { beginAssetLoad, requestAssetDetail, showAssetDetail };
