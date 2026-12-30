// 设置页入口。保留函数声明供注册表在模块求值期引用。
// 跨页依赖只在调用时交给子模块，渲染与异步补全顺序由这里协调。
import {
  closeModelModal, currentThinkingRaw, loadSettings, modelModalShell, refreshStatus,
  renderExperimentalSettingsSection, renderSettings, renderThinkingSeg, thinkingStops
} from '../app.js';
import { api } from '../core/api.js';
import { renderModelReplacementSection, hasUnsavedModelReplacement } from './model-replacement.js';
import './vision-scan.js';
import { THEME_VALUES } from '../core/constants.js';
import { askForConfirmation, extraBodyText, splitRowsHtml, syncSettingsSaveBar } from '../core/dom-util.js';
import { $ } from '../core/dom.js';
import {
  effectivePriceFor, hostOfUrl, initialServiceNote, onebotIssueText, onebotStatusLineHtml,
  parseList, uiServiceOfUrl
} from '../core/format.js';
import { refreshIntervalMs, state } from '../core/state.js';
import { loadChats, renderChatSection } from './chat.js';
import {
  renderDailyMomentsSection, renderGroupGameSection, renderQzoneInteractionSection,
  renderRemindersSection
} from './moments.js';
import { renderPersonaSection } from './persona.js';
import { renderLifeFeedSection } from './life-feed.js';
import { hydratePlatformGates, hydratePlatformVoiceSelect, renderPlatformSection } from './platform.js';
import { bindSnowlumaActions, hydrateSnowlumaPanel } from './snowluma.js';
import { applyIcons } from '../core/icons.js';
import { enhanceSeg } from '../core/segment.js';
import { bindAppearanceControls, renderAppearanceBlock } from './settings-appearance.js';
import { loadSessions } from './sessions.js';
import { renderMagpieBridgeCard } from './settings-magpie.js';
import { bindCrossSectionControls, bindSettingsEvents, isSplitThinking } from './settings-bind.js';
import { supportsConfigReview } from './settings-review.js';
import { renderAsrSection } from './settings-voice.js';
import {
  bindExtensionSettings, hydrateExtensionStatus, renderKnowledgeSection, renderMcpSection,
  renderMemesSection, renderModerationSection
} from './settings-extensions.js';
import { refreshAutoUpdateStatus, timeControlTargetOptions } from './status.js';
import { loadUsageView } from './usage.js';
import { renderSearchSection, memorySettingsHtml } from './settings-search-memory.js';
import { renderAllowSection, renderMessageTypesSection, renderMuteSection, tokenSaverHtml } from './settings-message-access.js';
import { renderDesktopSection, onebotSettingsHtml } from './settings-system.js';
import { timeControlHtml, timeRuleHtml } from './settings-time.js';
import { thinkingView } from './settings-thinking.js';
import { updateThinkingControls } from './settings-thinking-controls.js';
import { apiSettingsHtml } from './settings-api-form.js';
import { showModelPicker, showModelAdd, showModelDelete } from './settings-model-dialogs.js';
import { mountWhitelistPicker, showBlocklist } from './settings-list-dialogs.js';
import { refreshPriceFields, showPriceEditor } from './settings-price-dialog.js';
import { paintSettingsSidebar, clearMenuReveal } from './settings-sidebar.js';
import { cardifySettings, markSwitchRows, bindDirtyTracking } from './settings-cards.js';
import { settingsSectionHtml } from './settings-sections.js';

/** 把设置解析成实际要应用的主题名。 */
function resolveTheme(pref) {
  if (THEME_VALUES.includes(pref) && pref !== 'system') return pref;
  // system：跟随系统
  try {
    return (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
  } catch { return 'dark'; }
}

function startListPoller() {
  if (state.listPoller) clearInterval(state.listPoller);
  state.listPoller = setInterval(() => {
    if (state.tab === 'control') refreshAutoUpdateStatus();
    if (state.tab === 'sessions') loadSessions({ quiet: true });
    if (state.tab === 'chats') loadChats({ quiet: true });
    if (state.tab === 'usage') loadUsageView();   // 无 force：只更新数值，不重建 DOM
    if (state.tab === 'settings') refreshStatus();
  }, refreshIntervalMs());
}

async function selectSettingsSection(section) {
  if (section === state.settingsSection) return;
  if ((state.settingsDirty || hasUnsavedModelReplacement())
    && !await askForConfirmation('当前分区有未保存的改动，切换后会丢失。确定切换？')) return;
  state.settingsSection = section;
  state.settingsDirty = false;
  state.modelReplacementDirty = {};
  state.modelReplacementTriggerDirty = {};
  renderSettings();
}

function renderSettingsSidebar() {
  return paintSettingsSidebar({ state, onebotIssueText, selectSettingsSection });
}

function resetMenuReveal() {
  return clearMenuReveal();
}

function renderSettingsImpl() {
  state.settingsFormEpoch++;
  const c = state.config;
  const box = $('#settings-form');
  const previous = box.dataset.section;
  box.dataset.section = state.settingsSection || 'api';
  if (previous && previous !== box.dataset.section) box.scrollTop = 0;
  renderSettingsSidebar();
  box.innerHTML = renderSettingsSection(c);
  cardifySettings(box);
  markSwitchRows(box);
  bindDirtyTracking(state, syncSettingsSaveBar, loadSettings.ownsDraft);
  // 主题选择器等静态节点上的 data-icon 在这里注入 SVG（幂等）
  applyIcons(box);
  // 分段控件（思考档位、外观页的十来组）：插滑块并定位到当前档
  enhanceSeg(box);
  bindAppearanceControls();
  bindSettingsEvents(c);
  bindCrossSectionControls();
  bindExtensionSettings();
  hydrateExtensionStatus();
  // 「平台能力」页的异步补全：语音音色目录、每项的工具清单、闸门用量、按群覆盖编辑器
  // （不在这一页时各自 no-op）
  hydratePlatformVoiceSelect();
  hydratePlatformGates();
  // OneBot 页的「协议端（SnowLuma）」面板：读版本 + 绑按钮（不在这一页时各自 no-op）
  hydrateSnowlumaPanel();
  bindSnowlumaActions();
}

function renderSettingsSection(c) {
  return settingsSectionHtml(c, {
    renderExperimentalSettingsSection, state, renderChatSection, renderDailyMomentsSection,
    renderGroupGameSection, renderQzoneInteractionSection, renderRemindersSection,
    renderPersonaSection, renderLifeFeedSection, renderPlatformSection, renderAppearanceBlock,
    supportsConfigReview, renderAsrSection, renderKnowledgeSection, renderMcpSection,
    renderMemesSection, renderModerationSection, renderApiSection, renderSearchSection,
    renderMemorySettingsSection, renderTimeControlSection, renderAllowSection,
    renderMessageTypesSection, renderMuteSection, renderTokenSaverSection, renderDesktopSection,
    renderOnebotSection
  });
}

function settingsThinkingView() {
  return thinkingView({ currentThinkingRaw, hostOfUrl, renderThinkingSeg, thinkingStops, uiServiceOfUrl });
}

function renderApiSection(c) {
  return apiSettingsHtml(c, {
    state, renderModelReplacementSection, extraBodyText, splitRowsHtml, initialServiceNote,
    renderMagpieBridgeCard, isSplitThinking, ...settingsThinkingView()
  });
}

function renderMemorySettingsSection(c) {
  return memorySettingsHtml(c, state);
}

function renderTimeControlSection(c) {
  return timeControlHtml(c, state, timeControlTargetOptions, renderTimeRuleEditor);
}

function renderTimeRuleEditor() {
  return timeRuleHtml(state);
}

function syncThinkingUi(url, paramsOverride, splitOverride) {
  return updateThinkingControls(url, paramsOverride, splitOverride, {
    state, splitRowsHtml, hostOfUrl, isSplitThinking, ...settingsThinkingView()
  });
}

function renderTokenSaverSection(c) {
  return tokenSaverHtml(c, state);
}

function renderOnebotSection(c) {
  return onebotSettingsHtml(c, onebotStatusLineHtml);
}

function openModelPicker() {
  return showModelPicker({ state, closeModelModal, loadSettings, modelModalShell });
}

function openModelAddModal(baseUrl, apiKey, remoteModels) {
  return showModelAdd(baseUrl, apiKey, remoteModels, { state, closeModelModal, loadSettings, modelModalShell });
}

function openModelDeleteModal() {
  return showModelDelete({ state, closeModelModal, loadSettings, modelModalShell, askForConfirmation });
}

// ── 白名单可视化选择器 ──
async function openWhitelistPicker(kind) {
  const isGroups = kind === 'groups';
  // 打开前的文案先快照：取消失败/取消关闭时要还原回去。
  // 以前"取消"只做了 overlay.remove()，标签就一直停在"拉取中…"（2026-09-29 用户实测）
  const resultEl = $('#pick-result');
  const prevLabel = resultEl ? resultEl.textContent : '';
  if (resultEl) resultEl.textContent = '拉取中…';
  let list;
  try {
    const data = await api(`/api/onebot/${kind}`);
    list = isGroups ? data.groups : data.friends;
  } catch (e) {
    if (resultEl) resultEl.textContent = `拉取失败：${e.message}（OneBot 未连接？）`;
    return;
  }
  if (!list?.length) {
    if (resultEl) resultEl.textContent = isGroups ? '没拉到群列表（检查 SnowLuma）' : '没拉到好友列表';
    return;
  }
  return mountWhitelistPicker({ isGroups, list, resultEl, prevLabel, parseList });
}

function openBlocklistModal() {
  return showBlocklist({ state, closeModelModal, modelModalShell });
}

function syncPriceDialogBilling() {
  return refreshPriceFields();
}

function openPriceDialog({ model, vendor } = {}) {
  return showPriceEditor(model, vendor, { state, effectivePriceFor, syncPriceDialogBilling });
}

export {
  openBlocklistModal, openModelAddModal, openModelDeleteModal, openModelPicker, openPriceDialog,
  openWhitelistPicker, renderSettingsImpl, renderTimeRuleEditor, resetMenuReveal, resolveTheme,
  selectSettingsSection, startListPoller, syncPriceDialogBilling, syncThinkingUi
};
