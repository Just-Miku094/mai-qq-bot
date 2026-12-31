// 功能页入口。加载器保留原有等待边界，渲染与写操作按调用接收状态和回调。
import { closeModelModal, loadFriendFeaturePage, loadIdentityFeaturePage, loadIncidentFeaturePage, modelModalShell, switchTab } from '../app.js';
import { api, configRevision } from '../core/api.js';
import { ASSET_KINDS } from '../core/constants.js';
import { askForConfirmation, identityPilotSettingsPatch, readAssetImage, setBoxError, setHtmlIfChanged, syncGraduatedFeatureNavigation } from '../core/dom-util.js';
import { esc } from '../core/dom.js';
import { iconSvg } from '../core/icons.js';
import { chatNameOf, clampInt, fmtTime, fmtTok, formatChatTitle } from '../core/format.js';
import { unzipStickerImages } from '../core/zip-images.js';
import { state } from '../core/state.js';
import { assetSummaryHtml, stickerCardsHtml } from './features/asset-summary.js';
import { slangRowsHtml, researchRowsHtml } from './features/slang-assets.js';
import { identityRowsHtml, memoryRowsHtml, assetChatOptionsHtml } from './features/identity-assets.js';
import { trackAssetWrite, refreshAfterMutation } from './features/write-window.js';
import { applyResearchDecision, showResearchDetail, editSlangAdmission } from './features/research.js';
import { showStickerBatch, processStickerSelection } from './features/sticker-batch.js';
import { editStickerAsset, editSlangAsset } from './features/content-editors.js';
import { editIdentityAsset, editMemoryAsset } from './features/profile-editors.js';
import { removeAssetRecord } from './features/remove.js';
import { paintAssetObservatory } from './features/observatory.js';
import { beginAssetLoad, requestAssetDetail, showAssetDetail } from './features/asset-query.js';
import { showFriendReadError, actOnIncomingFriend, actOnFriendProposal } from './features/friend-decisions.js';
import { prepareIncomingRequests, paintIncomingRequests } from './features/requests.js';
import { prepareFriendProposals, paintFriendProposals } from './features/proposals.js';
import { prepareFriendOpportunities, paintFriendOpportunities } from './features/opportunities.js';
import { paintFriendSettings, persistFriendSettings } from './features/friends.js';
import { bindProfileRows, paintIdentityPage } from './features/identity.js';
import { beginSlangPage, requestSlangPage, paintSlangPage, persistSlangSettings } from './features/slang.js';
import { paintIncidentPage, persistIncidentSettings } from './features/incidents.js';
import { experimentStatusNodes, requestExperimentStatuses, paintExperimentStatuses } from './features/experiments.js';

// 事件触发或异步写入完成后再解析刷新入口，直接返回原结果。
function reloadAssets(...args) { return loadAssetObservatory(...args); }
function repaintAssets(...args) { return renderAssetObservatory(...args); }
function reloadProfiles(...args) { return loadIdentityFeaturePage(...args); }
function reloadFriends(...args) { return loadFriendFeaturePage(...args); }
function reloadIncidents(...args) { return loadIncidentFeaturePage(...args); }
function reloadSlang(...args) { return loadSlangFeaturePage(...args); }
function confirmFeatureAction(...args) { return askForConfirmation(...args); }

function renderAssetSummary(overview) { return assetSummaryHtml(overview, { fmtTok }); }
function renderStickerAssets(data) { return stickerCardsHtml(data, { fmtTok, state }); }
function renderSlangAssets(data) { return slangRowsHtml(data, { fmtTok }); }
function renderSlangResearch(data) { return researchRowsHtml(data, { chatNameOf, fmtTok, formatChatTitle }); }

function decideSlangResearch(entry, action) {
  return applyResearchDecision(entry, action, {
    askForConfirmation: confirmFeatureAction, state, openSlangResearchDetail, openSlangAdmissionEditor,
    loadAssetObservatory: reloadAssets
  });
}

function openSlangResearchDetail(id) {
  return showResearchDetail(id, { closeModelModal, modelModalShell, chatNameOf, fmtTime, fmtTok, formatChatTitle });
}

function assetEditorBindings() {
  return { closeModelModal, modelModalShell, withAssetWrite, finishAssetMutation };
}
function textEditorBindings() {
  return { ...assetEditorBindings(), assetChatOptions };
}
function openSlangAdmissionEditor(entry) { return editSlangAdmission(entry, assetEditorBindings()); }
function renderIdentityAssets(data) { return identityRowsHtml(data, { fmtTok }); }
function renderMemoryAssets(data) { return memoryRowsHtml(data, { chatNameOf, fmtTime, formatChatTitle }); }
function assetChatOptions(selected = '') { return assetChatOptionsHtml(selected, { chatNameOf, formatChatTitle, state }); }
function withAssetWrite(fn) { return trackAssetWrite(fn, { state }); }

function finishAssetMutation(overlay) {
  return refreshAfterMutation(overlay, { closeModelModal, loadIdentityFeaturePage: reloadProfiles, state, loadAssetObservatory: reloadAssets });
}

function openStickerBatchImport() {
  return showStickerBatch({
    ...assetEditorBindings(), readAssetImage: (...args) => readAssetImage(...args), unzipStickerImages
  });
}

function openStickerAssetEditor(entry = null) {
  return editStickerAsset(entry, { ...assetEditorBindings(), readAssetImage: (...args) => readAssetImage(...args) });
}

function runStickerBulkAction(ids, label, action) {
  return processStickerSelection(ids, label, action, { state, withAssetWrite, loadAssetObservatory: reloadAssets });
}

function openSlangAssetEditor(entry = null) { return editSlangAsset(entry, textEditorBindings()); }
function openIdentityAssetEditor(entry = null) { return editIdentityAsset(entry, textEditorBindings()); }
function openMemoryAssetEditor(entry = null) { return editMemoryAsset(entry, textEditorBindings()); }

function openAssetEditor(kind, entry = null) {
  if (kind === 'stickers') return openStickerAssetEditor(entry);
  if (kind === 'slang') return openSlangAssetEditor(entry);
  if (kind === 'identities') return openIdentityAssetEditor(entry);
  return openMemoryAssetEditor(entry);
}

function deleteAsset(kind, entry, cardEl = null) {
  return removeAssetRecord(kind, entry, cardEl, {
    loadIdentityFeaturePage: reloadProfiles, askForConfirmation: confirmFeatureAction, fmtTok, state, renderAssetObservatory: repaintAssets,
    loadAssetObservatory: reloadAssets
  });
}

function renderAssetObservatory() {
  return paintAssetObservatory({
    ASSET_KINDS, askForConfirmation: confirmFeatureAction, iconSvg, fmtTime, state, renderAssetSummary,
    renderStickerAssets, renderSlangAssets, renderSlangResearch, decideSlangResearch,
    openStickerBatchImport, runStickerBulkAction, openAssetEditor, deleteAsset,
    renderAssetObservatory: repaintAssets, loadAssetObservatory: reloadAssets
  });
}

async function loadAssetObservatory({ refreshStickers = false } = {}) {
  const load = beginAssetLoad(state);
  if (!load) return;
  const { box, requestId, kind, assetQuery, slangStatus, slangResearchState } = load;
  try {
    const [overview, chats] = await Promise.all([
      api('/api/assets/overview'),
      api('/api/chats').catch(() => ({ chats: [] }))
    ]);
    if (
      state.tab !== 'assets'
      || requestId !== state.assetLoadSeq
      || kind !== state.assetKind
    ) return;
    const query = encodeURIComponent(assetQuery || '');
    const task = requestAssetDetail(kind, query, slangStatus, slangResearchState, refreshStickers);
    const detail = task ? await task.request : { entries: [] };
    showAssetDetail(state, load, overview, chats, detail, renderAssetObservatory);
  } catch (error) {
    if (requestId !== state.assetLoadSeq || state.tab !== 'assets') return;
    box.innerHTML = `<div class="empty-hint">资产读取失败：${esc(error.message)}</div>`;
  }
}

function decideIncomingFriendRequest(id, decision, remark = '') {
  return actOnIncomingFriend(id, decision, remark, { loadFriendFeaturePage: reloadFriends, askForConfirmation: confirmFeatureAction });
}

async function loadIncomingFriendRequests(status) {
  const box = prepareIncomingRequests(status);
  if (!box) return;
  let data;
  try { data = await api('/api/identity-pilot/incoming-friend-requests?limit=100'); }
  catch (error) { showFriendReadError(box, error); return; }
  paintIncomingRequests(box, data, { state, fmtTime, decideIncomingFriendRequest });
}

function decideFriendProposal(id, decision) {
  return actOnFriendProposal(id, decision, { loadFriendFeaturePage: reloadFriends, askForConfirmation: confirmFeatureAction, state });
}

async function loadFriendProposals(status) {
  const box = prepareFriendProposals(status);
  if (!box) return;
  let data;
  try { data = await api('/api/identity-pilot/friend-proposals?limit=100'); }
  catch (error) { showFriendReadError(box, error); return; }
  paintFriendProposals(box, data, { fmtTime, decideFriendProposal });
}

async function loadFriendOpportunities(status) {
  const box = prepareFriendOpportunities(status);
  if (!box) return;
  let data;
  try { data = await api('/api/identity-pilot/friend-opportunities?limit=100'); }
  catch (error) { showFriendReadError(box, error); return; }
  paintFriendOpportunities(box, data, { fmtTime, fmtTok });
}

function bindFeatureAssetActions(rootSelector, kind, entries) {
  return bindProfileRows(rootSelector, kind, entries, { openAssetEditor, deleteAsset });
}

function renderIdentityFeaturePageImpl(status, identities, memories, options = {}) {
  return paintIdentityPage(status, identities, memories, options, {
    loadIdentityFeaturePage: reloadProfiles, setHtmlIfChanged, iconSvg, fmtTime, fmtTok, state,
    renderIdentityAssets, renderMemoryAssets, openAssetEditor, bindFeatureAssetActions
  });
}

function renderFriendFeaturePageImpl(c, status) {
  return paintFriendSettings(c, status, {
    loadFriendFeaturePage: reloadFriends, setHtmlIfChanged, iconSvg, fmtTime, fmtTok, saveFriendFeatureConfig
  });
}

function saveFriendFeatureConfig() {
  return persistFriendSettings({
    loadFriendFeaturePage: reloadFriends, identityPilotSettingsPatch, syncGraduatedFeatureNavigation,
    clampInt, state
  });
}

function renderSlangFeaturePage(c, status) {
  return paintSlangPage(c, status, {
    switchTab, setHtmlIfChanged, iconSvg, fmtTok, state, saveSlangFeatureConfig, loadSlangFeaturePage: reloadSlang
  });
}

function saveSlangFeatureConfig() {
  return persistSlangSettings({ syncGraduatedFeatureNavigation, clampInt, state, loadSlangFeaturePage: reloadSlang });
}

async function loadSlangFeaturePage() {
  const box = beginSlangPage();
  if (!box) return;
  try {
    const [cfg, status] = await requestSlangPage();
    if (state.tab !== 'slang') return;
    state.config = cfg;
    syncGraduatedFeatureNavigation(cfg);
    renderSlangFeaturePage(cfg, status);
  } catch (error) {
    setBoxError(box, `<div class="empty-hint">黑话研究读取失败：${esc(error.message)}</div>`);
  }
}

function renderIncidentFeaturePageImpl(c, status, incidents = [], options = {}) {
  return paintIncidentPage(c, status, incidents, options, {
    loadIncidentFeaturePage: reloadIncidents, askForConfirmation: confirmFeatureAction, setHtmlIfChanged, iconSvg, fmtTime, fmtTok,
    state, saveIncidentFeatureConfig
  });
}

function saveIncidentFeatureConfig() { return persistIncidentSettings({ loadIncidentFeaturePage: reloadIncidents, clampInt, state }); }

async function loadExperimentalFeatureStatuses() {
  if (state.graduationPosting?.() || state.tab !== 'settings' || state.settingsSection !== 'experiments') return;
  const read = state.experimentRead = { epoch: state.settingsFormEpoch };
  const scope = state.settingsScope();
  const revision = configRevision(state.config);
  const nodes = experimentStatusNodes();
  const results = await requestExperimentStatuses();
  if (read !== state.experimentRead || !scope.current() || state.settingsDirty || state.graduationPosting?.()
    || revision !== configRevision(state.config)) return;
  const now = experimentStatusNodes();
  if (Object.keys(nodes).some(key => nodes[key] !== now[key])) return;
  paintExperimentStatuses(state, nodes, results);
}

export {
  loadAssetObservatory, loadExperimentalFeatureStatuses, loadFriendOpportunities, loadFriendProposals,
  loadIncomingFriendRequests, loadSlangFeaturePage, renderAssetObservatory, renderFriendFeaturePageImpl,
  renderIdentityFeaturePageImpl, renderIncidentFeaturePageImpl
};
