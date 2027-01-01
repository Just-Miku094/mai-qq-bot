// 设置页事件按原顺序同步注册。依赖在每次绑定时传入，编辑草稿和控件只属于本次表单。
'use strict';
import { bindDailyWriter } from '../core/daily-writer.js';
import { currentThinkingRaw, loadSettings, refreshStatus, renderSettings, switchTab } from '../app.js';
import { api, configRevision } from '../core/api.js';
import { bindModelReplacementControls } from './model-replacement.js';
import { ASR_SERVICES, MODEL_SERVICES_UI, QZONE_RUN_LABELS } from '../core/constants.js';
import { askForConfirmation, bindSettingsSaveBarExtra, syncSettingsSaveBar, bindPeekToggle, requestExperimentOwnerUin, syncClampedInputs } from '../core/dom-util.js';
import { bindKeyToggles, enteredCredential } from './key-toggles.js';
import { $, $$, esc } from '../core/dom.js';
import {
  asrSlotOf, hostOfUrl, mulOf, paramActiveForProbability, segOfProbability, sliderDesc
} from '../core/format.js';
import { state } from '../core/state.js';
import { loadExperimentalFeatureStatuses } from './features.js';
import { bindAdminBriefingRunButton } from './moments.js';
import { openMemoryModelPicker } from './memory.js';
import {
  cancelLivingMemoryGraduation, launchExperimentalFeature, loadDailyMomentsStatus, loadGroupGameView, loadQzoneInteractionStatus,
  loadRemindersView, momentStatusLabel, renderMomentWindowRow
} from './moments.js';
import { renderSessionPicker } from '../core/session-picker.js';
import {
  applyPersonaDraft, currentPersonaId, defaultPersonaFold, flushPersonaSectionEdit, openPersonaCreateModal, parsePersonaCard,
  replacePersonaSectionBody,
  personaBaseCardId, personaDraftDirty, personaSectionBody, savedPersonaId, syncPersonaButtons
} from './persona.js';
import { collectConfigDraft, saveConfig } from './settings-save.js';
import { bindConfigReview, supportsConfigReview } from './settings-review.js';
import { bindMagpieBridgeEvents } from './settings-magpie.js';
import { bindImageGenPreset, bindTtsControls, bindVoicePreview } from './settings-voice.js';
import { bindHumanizePreset, bindHumanizeRecommend, bindProactiveWindowEditor, loadHumanizeState } from './chat.js';
import { bindSearchTest } from './search-test.js';
import { hydrateExtensionStatus } from './settings-extensions.js';
import {openBlocklistModal, openModelAddModal, openModelDeleteModal, openModelPicker, openPriceDialog,
  openWhitelistPicker, renderTimeRuleEditor, startListPoller, syncThinkingUi} from './settings.js';
import { loadTimeControlStatus, updateTimeControlLiveState } from './status.js';
import {
  addChannelFeed, onChannelFeedAction, openBatchPriceModal, refreshModelPriceCard, renderChannelFeeds,
  renderPriceFeedStatus, runChannelProbe
} from './usage.js';
import { sliderFillPos } from './settings-bind/slider-position.js';
import { bindSpaceRuns } from './settings-bind/space.js';
import { bindConsoleTokenChange } from './settings-bind/console-token.js';
import { bindSearchProviderForm } from './settings-bind/search-providers.js';
import { bindResponseAndCollectionSliders } from './settings-bind/sliders.js';
import { bindConversationOptions } from './settings-bind/conversation.js';
import { bindConversationOverrides } from './settings-bind/group-modes.js';
import { bindTierOverrides } from './settings-bind/group-tiers.js';
import { bindCostAndPriceControls } from './settings-bind/pricing.js';
import { bindSharedSectionActions } from './settings-bind/cross-section.js';
import { readActiveSchedule } from './settings-bind/time-draft.js';
import { bindScheduleEditor } from './settings-bind/time-editor.js';
import { bindSectionSaveButton } from './settings-bind/save.js';
import { bindExperimentActions } from './settings-bind/experiments.js';
import { bindDailyMomentActions } from './settings-bind/moments.js';
import { bindTranscriptionService } from './settings-bind/transcription.js';
import { bindImageGenerationTest } from './settings-bind/image-test.js';
import { bindTranscriptionModels } from './settings-bind/speech-models.js';
import { bindLocalTranscriptionActions } from './settings-bind/local-asr.js';
import { usesSeparateThinking } from './settings-bind/thinking-mode.js';
import { bindModelSelectors } from './settings-bind/model-controls.js';
import { bindProviderRequests } from './settings-bind/connectivity.js';
import { bindProviderModelRows } from './settings-bind/provider-rows.js';
import { bindProviderPreset } from './settings-bind/provider-preset.js';
import { bindThinkingFields } from './settings-bind/thinking.js';
import { bindThinkingProbe } from './settings-bind/probe.js';
import { bindModelVisionState } from './settings-bind/vision.js';
import { bindPersonaDraftInputs } from './settings-bind/draft.js';
import { bindPersonaSectionControls } from './settings-bind/section-editor.js';
import { bindPersonaTextActions } from './settings-bind/card-editor.js';
import { bindPersonaHandoffReset } from './settings-bind/handoff.js';
import { bindPersonaLibraryActions } from './settings-bind/card-library.js';
import { bindAllowlistPickers } from './settings-bind/allowlist.js';

// 通用入口每次绘制都执行，已注册的控件由各自的节点标记判断。
function bindCrossSectionControls() {
  bindSharedSectionActions({
    api, askForConfirmation, $, state, bindAdminBriefingRunButton, loadGroupGameView,
    loadRemindersView, renderSessionPicker
  });
}

function captureTimeControlRule() {
  readActiveSchedule({ $, $$, state });
}

function bindTimeControlEvents() {
  bindScheduleEditor({
    $, state, renderTimeRuleEditor, loadTimeControlStatus, updateTimeControlLiveState,
    captureTimeControlRule
  });
}

function isSplitThinking(c) {
  return usesSeparateThinking(c, currentThinkingRaw);
}

// 设置页事件绑定：原先 1544 行的单函数按安全边界切成 4 段；顺序、条件、守卫未动。
function bindSettingsEvents(c) {
  bindSettingsSaveAndSections();
  bindSettingsListsAndGroups(c);
  bindSettingsModelsAndKeys(c);
  bindSettingsPersonaAndVision();
  bindProactiveWindowEditor();
  bindHumanizePreset(); bindHumanizeRecommend(); if (state.settingsSection === 'chat') loadHumanizeState();
}

function bindSettingsSaveAndSections() {
  if (state.settingsSection === 'time-control') bindTimeControlEvents();
  bindSectionSaveButton({
    loadSettings, refreshStatus, renderSettings, bindSettingsSaveBarExtra, syncSettingsSaveBar,
    syncClampedInputs, $, state, flushPersonaSectionEdit, syncPersonaButtons, collectConfigDraft,
    saveConfig, bindConfigReview, supportsConfigReview, bindMagpieBridgeEvents,
    hydrateExtensionStatus, startListPoller
  });
  bindExperimentActions({
    renderSettings, switchTab, requestExperimentOwnerUin, $, state, configRevision, syncSettingsSaveBar,
    loadExperimentalFeatureStatuses, cancelLivingMemoryGraduation, launchExperimentalFeature,
    saveConfig
  });
  bindDailyMomentActions({
    bindDailyWriter, api, askForConfirmation, $, $$, state, loadDailyMomentsStatus,
    momentStatusLabel, renderMomentWindowRow, saveConfig
  });
  if ((state.settingsSection || 'api') === 'asr') {
    const bindPreview = bindImageGenerationTest({ api, $, state });
    bindTranscriptionService({
      ASR_SERVICES, $, asrSlotOf, state, bindImageGenPreset, bindTtsControls,
      bindVoicePreview: () => bindVoicePreview(bindPreview)
    });
    bindTranscriptionModels({ api, enteredCredential, $, esc, state });
    bindLocalTranscriptionActions({ loadSettings, renderSettings, api, askForConfirmation, $, esc });
  }
}

// 每次增删前重新核验整张表。损坏时只提示，不从空表重建，也不回写部分项。
function groupOverrideEditor($, kind, { groupOverrideError, groupOverrideText, parseGroupOverrideDraft }) {
  const selector = '#' + kind + '-group-json';
  const field = $(selector);
  const warn = () => {
    const note = $('#cfg-save-result');
    if (note) note.textContent = note.title = groupOverrideError(kind).message;
    return null;
  };
  const read = () => {
    if (!field || $(selector) !== field) return warn();
    try { return parseGroupOverrideDraft(field, kind); } catch { return warn(); }
  };
  const update = (id, value, remove) => {
    const map = read();
    if (!map) return false;
    if (remove && !Object.hasOwn(map, id)) return true;
    const next = remove ? map : { ...map, [id]: value };
    if (remove) delete next[id];
    const text = groupOverrideText(kind, next);
    if (!text) return warn();
    field.value = text;
    // 选择器和滑条已有冒泡事件，只有清除是按钮点击。
    if (remove) field.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  };
  return { read, set: (id, value) => update(id, value, false), clear: id => update(id, undefined, true) };
}

function bindSettingsListsAndGroups(c) {
  bindSpaceRuns({
    api, QZONE_RUN_LABELS, askForConfirmation, $, $$, state, loadQzoneInteractionStatus,
    saveConfig
  });
  bindConsoleTokenChange({ api, bindPeekToggle, $, state });
  bindSearchProviderForm({ state, renderSettings, syncSettingsSaveBar, api, askForConfirmation, bindPeekToggle, $, bindSearchTest });
  bindResponseAndCollectionSliders({ $, paramActiveForProbability, segOfProbability, sliderDesc, sliderFillPos });
  bindConversationOptions({ $ });
  const groupTools = state.groupOverrides && { ...state.groupOverrides, editor: groupOverrideEditor };
  bindConversationOverrides(c, { api, $, esc, groupTools });
  bindTierOverrides(c, {
    api, $, esc, groupTools, paramActiveForProbability, segOfProbability, sliderDesc, sliderFillPos
  });
  bindCostAndPriceControls({
    api, $, $$, mulOf, state, saveConfig, openBlocklistModal, openPriceDialog, addChannelFeed,
    onChannelFeedAction, openBatchPriceModal, refreshModelPriceCard, renderChannelFeeds,
    renderPriceFeedStatus, runChannelProbe
  });
}

function bindSettingsModelsAndKeys(c) {
  bindModelSelectors({
    bindModelReplacementControls, bindKeyToggles, $, openMemoryModelPicker, openModelPicker
  });
  // 模型服务区的提示统一走这里：写 state + DOM，loadSettings() 重渲染后仍能显示
  // （此前保存成功会顺手重渲染，把刚写好的提示清掉，用户看不到结果）。
  function setProviderHint(text) {
    state.lastProviderHint = String(text || '');
    const el = document.getElementById('provider-action-hint');
    if (el) el.textContent = state.lastProviderHint;
  }
  // 旧版密钥显示器没有地址归属。滚动发布期间仅允许保留草稿，不回读别家的密钥。
  if (!$('#cfg-apikey')?.providerOwner) {
    for (const id of ['cfg-apikey-toggle', 'test-provider-btn', 'fetch-current-models-btn',
      'probe-thinking-btn', 'confirm-add-provider-btn']) $('#' + id)?.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      setProviderHint('页面版本已变化，请保留草稿，刷新后再操作。');
    }, true);
  }
  bindProviderRequests({ api, enteredCredential, $, openModelAddModal, setProviderHint });
  bindProviderModelRows({ loadSettings, api, enteredCredential, $, esc, state, setProviderHint });
  bindProviderPreset({ MODEL_SERVICES_UI, $, hostOfUrl, syncThinkingUi });
  bindThinkingFields({ $, hostOfUrl, state, syncThinkingUi });
  bindThinkingProbe({ api, enteredCredential, $, hostOfUrl, state, syncThinkingUi });
  bindModelVisionState(c, { $, state, openModelDeleteModal });
}

function bindSettingsPersonaAndVision() {
  bindPersonaDraftInputs({ $, $$, state, applyPersonaDraft, syncPersonaButtons });
  bindPersonaSectionControls({
    $, state, flushPersonaSectionEdit, replacePersonaSectionBody, personaBaseCardId,
    personaSectionBody, syncPersonaButtons
  });
  bindPersonaTextActions({
    $, state, defaultPersonaFold, flushPersonaSectionEdit, parsePersonaCard, personaBaseCardId,
    syncPersonaButtons
  });
  bindPersonaHandoffReset({ api, askForConfirmation, $, flushPersonaSectionEdit, personaDraftDirty });
  bindPersonaLibraryActions({
    loadSettings, api, askForConfirmation, $, state, applyPersonaDraft, currentPersonaId,
    openPersonaCreateModal, savedPersonaId, syncPersonaButtons
  });
  bindAllowlistPickers({ $, openWhitelistPicker });
}

export { bindCrossSectionControls, bindSettingsEvents, captureTimeControlRule, isSplitThinking };
