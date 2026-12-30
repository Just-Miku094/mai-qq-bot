// QQ Agent 控制台。旧模块保留求值次序，页面控制器通过参数接收环内依赖。
// 入口只负责登记钩子、转交页面动作、绑定顶层控件及选择启动时机。
import './core/api.js';
import './pages/runtime-diagnostics.js';
import { hasUnsavedModelReplacement } from './pages/model-replacement.js';
import './core/constants.js';
import { afterRender, askForConfirmation, bindPeekToggle, closeDialog, hideLoading, initSessionScrollLoader, pollUntilReady, revealLoadingIfSlow,
  scheduleChatsRefresh, setBoxError, setLoadingStatus, syncGraduatedFeatureNavigation } from './core/dom-util.js';
import './core/dom.js';
import './core/style-values.js';
import { clampInt, fmtTime, formatElapsed, formatReleaseNotes, formatRevision, hostOfUrl, legacyServiceDeployed, onebotIssueText,
  serviceTileState, serviceUrl, uiServiceOfUrl, versionWithRevision } from './core/format.js';
import { QARegistry } from './core/registry.js';
import { applyIcons } from './core/icons.js';
import './core/select-menu.js';
import './core/appearance.js';
import './core/theme-transition.js';
import './core/side-nav.js';
import './core/glass-refract.js';
import { pendingSessionDetail, refreshIntervalMs, startUpdateProgressTicker, state } from './core/state.js';
import { loadChatMessages, loadChats } from './pages/chat.js';
import { loadOverview } from './pages/overview.js';
import { loadAssetObservatory, loadExperimentalFeatureStatuses, loadFriendOpportunities, loadFriendProposals, loadIncomingFriendRequests,
  loadSlangFeaturePage, renderAssetObservatory, renderFriendFeaturePageImpl, renderIdentityFeaturePageImpl, renderIncidentFeaturePageImpl } from './pages/features.js';
import { loadMemoryView, renderMemoryList } from './pages/memory.js';
import { loadLivingMemoryPage } from './pages/living-memory.js';
import { loadPluginsPage } from './pages/plugins.js';
import { stopQrPoll } from './pages/plugin-settings.js';
import { refreshPendingBadge } from './pages/plugin-pending.js';
import { loadSkillsPage } from './pages/skills.js';
import './pages/social-topology.js';
import { renderExperimentalSettingsSectionImpl } from './pages/moments.js';
import { applySessionUpdate, leaveSessionView, loadSessionDetail, loadSessions, renderSessionList } from './pages/sessions.js';
import { renderSettingsImpl, resetMenuReveal, resolveTheme, selectSettingsSection, startListPoller, syncPriceDialogBilling } from './pages/settings.js';
import { ignoreUpdateVersion, pauseAutoUpdate, refreshStatusImpl, renderLifecycleOverviewImpl, renderUpdateCheckNote, resumePause,
  runManualUpdate, runUpdateFromNotice } from './pages/status.js';
import { deletePriceDialog, loadUsageView, savePriceDialog } from './pages/usage.js';
import { updateProgressStage, formatProgressElapsed, composeProgressText } from './pages/app-progress.js';
import { readThinkingValue, listThinkingStops, thinkingSegmentHtml } from './pages/app-thinking.js';
import { dismissModelOverlay, buildModelOverlay } from './pages/app-modal.js';
import { readUpdateNotice, showUpdateDialog } from './pages/app-maintenance-settings.js';
import { paintControlPanel } from './pages/app-control.js';
import { wireControlPanel } from './pages/app-control-events.js';
import { patchControlFields } from './pages/app-control-fields.js';
import { requestControlPanel } from './pages/app-control-request.js';
import { readThemePreference, paintTheme, readLocalAppearance, paintAppearance, readCurrentAppearance, mergeAppearance, paintSidePin,
  togglePinnedSidebar, cyclePreferredTheme } from './pages/app-appearance.js';
import { paintSetupBanner } from './pages/app-banner.js';
import { activateConsoleTab } from './pages/app-navigation.js';
import { readSettingsBundle, showSettingsBundle, readIdentityBundle, readIncidentBundle, readFriendBundle, refreshFriendLists, showBundleFailure,
  beginIdentityView, applyIdentityView, failIdentityView, beginIncidentView, applyIncidentView, failIncidentView, beginFriendView, failFriendView
} from './pages/app-page-data.js';
import { queueStatusRefresh, subscribeConsoleEvents } from './pages/app-events.js';
import { probeConsoleReady } from './pages/app-probe.js';
import { initializeConsole } from './pages/app-startup.js';
import { bindConsoleControls } from './pages/app-controls.js';

applyIcons(document);
QARegistry.register('renderExperimentalSettingsSection', renderExperimentalSettingsSectionImpl);
QARegistry.register('renderSettings', renderSettingsImpl);
QARegistry.register('renderIdentityFeaturePage', renderIdentityFeaturePageImpl);
QARegistry.register('renderFriendFeaturePage', renderFriendFeaturePageImpl);
QARegistry.register('renderIncidentFeaturePage', renderIncidentFeaturePageImpl);
QARegistry.register('refreshStatus', refreshStatusImpl);
QARegistry.register('renderLifecycleOverview', renderLifecycleOverviewImpl);
QARegistry.register('loadFriendFeaturePage', loadFriendFeaturePageImpl);

function renderExperimentalSettingsSection(c) {
  return QARegistry.transform('renderExperimentalSettingsSection', renderExperimentalSettingsSectionImpl(c), [c]);
}

function renderSettings(...args) { return afterRender('renderSettings', renderSettingsImpl, args); }
function renderIdentityFeaturePage(...args) { return afterRender('renderIdentityFeaturePage', renderIdentityFeaturePageImpl, args); }
function renderFriendFeaturePage(...args) { return afterRender('renderFriendFeaturePage', renderFriendFeaturePageImpl, args); }
function renderIncidentFeaturePage(...args) { return afterRender('renderIncidentFeaturePage', renderIncidentFeaturePageImpl, args); }

function refreshStatus(...args) { return QARegistry.dispatch('refreshStatus', ...args); }
function renderLifecycleOverview(...args) { return QARegistry.dispatch('renderLifecycleOverview', ...args); }
function loadFriendFeaturePage(...args) { return QARegistry.dispatch('loadFriendFeaturePage', ...args); }

function getThemePref() { return readThemePreference(); }
function applyTheme(pref) { return paintTheme(pref, { resolveTheme }); }
function getAppearancePref() { return readLocalAppearance(); }
function applyAppearance(pref = {}) { return paintAppearance(pref, { state, applyTheme }); }
function currentAppearance() { return readCurrentAppearance({ state, getAppearancePref }); }
function setAppearance(patch = {}, ev = null, { reveal = false } = {}) {
  return mergeAppearance(patch, ev, reveal, {
    applyAppearance: (...args) => applyAppearance(...args), currentAppearance
  });
}
function syncSideRailButton() { return paintSidePin({ currentAppearance }); }
function toggleSideRail() { return togglePinnedSidebar({ currentAppearance, setAppearance, syncSideRailButton }); }
function cycleTheme(ev) { return cyclePreferredTheme(ev, { setAppearance }); }

function renderBanner() { return paintSetupBanner({ onebotIssueText, state, resumePause: (...args) => resumePause(...args) }); }

// 搜索、状态栏和页内快捷入口使用与设置菜单相同的未保存确认。
async function showSettingsSection(section, anchor) {
  if (state.tab === 'settings') {
    await selectSettingsSection(section);
  } else {
    state.settingsSection = section;
    await switchTab('settings');
  }
  if (anchor && state.tab === 'settings' && state.settingsSection === section) {
    document.getElementById(anchor)?.scrollIntoView?.({ block: 'start' });
  }
}

function switchTab(name) {
  return activateConsoleTab(name, {
    hasUnsavedModelReplacement, askForConfirmation, state, loadChats, loadOverview, loadAssetObservatory, loadSlangFeaturePage, loadMemoryView,
    loadLivingMemoryPage, loadPluginsPage, stopQrPoll, refreshPendingBadge, loadSkillsPage, leaveSessionView, loadSessions, resetMenuReveal,
    loadUsageView, loadFriendFeaturePage, switchTab: (...args) => switchTab(...args), loadControlHub, loadSettings, loadIdentityFeaturePage,
    loadIncidentFeaturePage
  });
}

function updateProgressElapsed(update = {}) { return formatProgressElapsed(update, { formatElapsed }); }
function updateProgressText(update = {}) { return composeProgressText(update, { updateProgressElapsed }); }

function renderControlHub(data = {}) {
  return paintControlPanel(data, {
    fmtTime, formatRevision, legacyServiceDeployed, serviceTileState, serviceUrl, versionWithRevision, state, renderUpdateCheckNote,
    updateProgressStage, updateProgressElapsed, updateProgressText, bindControlHubHandlers, updateControlHubFields
  });
}
function updateControlHubFields(box, statuses, update) {
  return patchControlFields(box, statuses, update, {
    fmtTime, formatRevision, legacyServiceDeployed, serviceTileState, versionWithRevision, startUpdateProgressTicker, state,
    renderUpdateCheckNote, updateProgressStage, updateProgressElapsed, updateProgressText
  });
}
function bindControlHubHandlers() {
  return wireControlPanel({
    state, bindPeekToggle, pauseAutoUpdate, runManualUpdate, fmtTime, clampInt,
    loadControlHub: (...args) => loadControlHub(...args), askForConfirmation: (...args) => askForConfirmation(...args),
    renderControlHub: (...args) => renderControlHub(...args)
  });
}
function loadControlHub(...args) { return requestControlPanel({ setBoxError, state, renderControlHub: (...args) => renderControlHub(...args) }, ...args); }
function checkUpdateNotice() { return readUpdateNotice({ state, openUpdateNoticeDialog: (...args) => openUpdateNoticeDialog(...args) }); }
function openUpdateNoticeDialog(notice) { return showUpdateDialog(notice, { formatReleaseNotes, state }); }

bindConsoleControls({
  readState: () => state, bindPeekToggle, resumePause,
  refreshStatus: (...args) => refreshStatus(...args),
  askForConfirmation: (...args) => askForConfirmation(...args),
  switchTab: (...args) => switchTab(...args)
});

function scheduleStatusRefresh() { return queueStatusRefresh({ state, refreshStatus: (...args) => refreshStatus(...args) }); }
// 直接注册 session-update，其他动作在事件到达时取当前绑定。
function connectSSE() {
  return subscribeConsoleEvents({
    state, pendingSessionDetail, applySessionUpdate,
    scheduleChatsRefresh: (...a) => scheduleChatsRefresh(...a), loadChatMessages: (...a) => loadChatMessages(...a), loadChats: (...a) => loadChats(...a),
    loadOverview: (...a) => loadOverview(...a), loadAssetObservatory: (...a) => loadAssetObservatory(...a), loadExperimentalFeatureStatuses: (...a) => loadExperimentalFeatureStatuses(...a),
    loadSlangFeaturePage: (...a) => loadSlangFeaturePage(...a), renderAssetObservatory: (...a) => renderAssetObservatory(...a), loadMemoryView: (...a) => loadMemoryView(...a),
    renderMemoryList: (...a) => renderMemoryList(...a), loadLivingMemoryPage: (...a) => loadLivingMemoryPage(...a), loadSessionDetail: (...a) => loadSessionDetail(...a),
    loadSessions: (...a) => loadSessions(...a), refreshStatus: (...a) => refreshStatus(...a), loadFriendFeaturePage: (...a) => loadFriendFeaturePage(...a),
    renderControlHub: (...a) => renderControlHub(...a), loadControlHub: (...a) => loadControlHub(...a), scheduleStatusRefresh: (...a) => scheduleStatusRefresh(...a),
    loadIdentityFeaturePage: (...a) => loadIdentityFeaturePage(...a), loadIncidentFeaturePage: (...a) => loadIncidentFeaturePage(...a)
  });
}

loadSettings.ownsDraft = 'recoverable';
async function loadSettings() {
  state.settingsFormEpoch++;
  const owner = state.settingsScope?.({ loading: true });
  let bundle;
  try { bundle = await readSettingsBundle(); }
  catch (error) {
    if (!owner || owner.current()) showBundleFailure(error, setBoxError);
    return;
  }
  if (!owner || owner.current()) showSettingsBundle(bundle, { state, syncGraduatedFeatureNavigation, applyAppearance, getThemePref, renderSettings });
}

async function loadIdentityFeaturePage(options = {}) {
  const view = beginIdentityView(state);
  if (!view) return;
  try {
    const data = await readIdentityBundle(state);
    applyIdentityView(view.token, data, options, { state, syncGraduatedFeatureNavigation, renderIdentityFeaturePage });
  } catch (error) {
    failIdentityView(view, error, state, setBoxError);
  }
}

async function loadFriendFeaturePageImpl() {
  const box = beginFriendView();
  if (!box) return;
  try {
    const [cfg, status] = await readFriendBundle();
    if (state.tab !== 'friends') return;
    state.config = cfg;
    syncGraduatedFeatureNavigation(cfg);
    renderFriendFeaturePage(cfg, status);
    await refreshFriendLists(status, { loadIncomingFriendRequests, loadFriendProposals, loadFriendOpportunities });
  } catch (error) {
    failFriendView(box, error, setBoxError);
  }
}

async function loadIncidentFeaturePage(options = {}) {
  const view = beginIncidentView(state);
  if (!view) return;
  try {
    const data = await readIncidentBundle(state);
    applyIncidentView(view.token, data, options, { state, syncGraduatedFeatureNavigation, renderIncidentFeaturePage });
  } catch (error) {
    failIncidentView(view, error, state, setBoxError);
  }
}

function currentThinkingRaw(c) { return readThinkingValue(c, { hostOfUrl }); }
function thinkingStops(c) { return listThinkingStops(c, { uiServiceOfUrl }); }
function renderThinkingSeg(id, stops, cur, service, withOn) { return thinkingSegmentHtml(id, stops, cur, service, withOn); }

function closeModelModal(overlay) { return dismissModelOverlay(overlay); }
function modelModalShell({ head, body, foot = '', danger = false }) { return buildModelOverlay(head, body, foot, danger, { closeModelModal }); }

function bootLoop() {
  return probeConsoleReady({ hideLoading, pollUntilReady, state, loadOverview, loadMemoryView, loadSessions, refreshStatus: (...args) => refreshStatus(...args) });
}

function init() {
  return initializeConsole({
    closeDialog, initSessionScrollLoader, revealLoadingIfSlow, setLoadingStatus, syncGraduatedFeatureNavigation, refreshIntervalMs,
    readState: () => state, refreshPendingBadge: (...args) => refreshPendingBadge(...args),
    renderSessionList: (...args) => renderSessionList(...args), startListPoller, syncPriceDialogBilling, ignoreUpdateVersion,
    runUpdateFromNotice, deletePriceDialog, savePriceDialog, refreshStatus: (...args) => refreshStatus(...args), getThemePref, applyTheme,
    getAppearancePref, applyAppearance, syncSideRailButton, toggleSideRail, cycleTheme, bootLoop,
    showSettingsSection: (...args) => showSettingsSection(...args), checkUpdateNotice: (...args) => checkUpdateNotice(...args),
    connectSSE: (...args) => connectSSE(...args)
  });
}

// interactive 仍须等 DOMContentLoaded，避免依赖环内的 state 尚未初始化（ADR 0005）。
if (document.readyState === 'complete') init();
else document.addEventListener('DOMContentLoaded', init, { once: true });

export {
  applyAppearance, applyTheme, closeModelModal, currentAppearance, currentThinkingRaw, cycleTheme,
  getAppearancePref, getThemePref, loadFriendFeaturePage,
  loadIdentityFeaturePage, loadIncidentFeaturePage, loadSettings, modelModalShell, refreshStatus,
  renderBanner, renderControlHub, renderExperimentalSettingsSection, renderLifecycleOverview,
  renderSettings, renderThinkingSeg, setAppearance, showSettingsSection, switchTab, thinkingStops, updateProgressElapsed
};
