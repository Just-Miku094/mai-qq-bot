// 按当前分区同步采集。先完成校验和凭据分流，再由审阅或普通保存路径提交。
'use strict';

import { dailyWriterPatch } from '../core/daily-writer.js';
import { currentAppearance } from '../app.js';
import { api, configRevision } from '../core/api.js';
import { appearancePatch } from '../core/appearance.js';
import { ASR_SERVICES } from '../core/constants.js';
import {
  askConfigConflict, identityPilotSettingsPatch, setStatusLabel, syncGraduatedFeatureNavigation, syncSettingsSaveBar
} from '../core/dom-util.js';
import { $, $$ } from '../core/dom.js';
import {
  IO_PROFILES, asrHostOf, clampInt, hasOwnPrice, hostOfUrl, memThreshold, mulOf, normalizeAsrMax, normalizeImageGenMax,
  normalizeStickerCollectMax, normalizeStickerMax, parseList, sliderToTierUI
} from '../core/format.js';
import { state } from '../core/state.js';
import { pickedSessionValues } from '../core/session-picker.js';
import { buildPerChatPatch } from './persona-per-chat.js';
// 「平台能力」页的键表与配额行：渲染在 platform.js，这里只按同一份键名读控件
// （键名与 id 约定只维护一处；渲染和采集使用相同键表）。
import { ALL_GATE_KEYS, QUOTA_ROWS, gateCheckboxId, gateDefaultOn, hydratePlatformGates, privateFileMaxKiBValue } from './platform.js';
import { currentPersonaId } from './persona.js';
import { captureTimeControlRule } from './settings-bind.js';
import { enteredCredential } from './key-toggles.js';
import { supportsConfigReview } from './settings-review.js';
import { syncThinkingUi } from './settings.js';
import { numKeep, intKeep, intKeepPositive, isClock, parseJsonField, reviewInputError, createDraftReaders } from './settings-save/fields.js';
import { collectMcpDraft } from './settings-save/mcp.js';
import { collectKnowledgeDraft, collectMemoryDraft } from './settings-save/knowledge.js';
import { collectModerationDraft, collectAccessListsDraft } from './settings-save/access.js';
import { collectMessageTypesDraft, collectMuteDraft, collectTokenSaverDraft, collectTimeControlDraft } from './settings-save/messages.js';
import { collectExperimentsDraft, collectGroupGameDraft, collectRemindersDraft } from './settings-save/experiments.js';
import { collectLifeFeedDraft } from './settings-save/life-feed.js';
import { collectMomentsDraft } from './settings-save/moments.js';
import { collectQzoneDraft } from './settings-save/qzone.js';
import { collectModelDraft } from './settings-save/model.js';
import { collectFallbackModelDraft, collectProviderKeyDraft } from './settings-save/model-keys.js';
import { collectSpeechRecognitionDraft } from './settings-save/asr.js';
import { collectSpeechSynthesisDraft, collectImageGenerationDraft } from './settings-save/media.js';
import { collectSearchDraft } from './settings-save/search.js';
import { collectPersonaDraft } from './settings-save/persona.js';
import { collectConversationDraft, collectDeliveryDraft } from './settings-save/conversation.js';
import { collectProactiveDraft } from './settings-save/proactive.js';
import { collectHumanizeDraft } from './settings-save/humanize.js';
import { collectStickerDraft } from './settings-save/sticker.js';
import { collectStoreDraft, collectFailureNoticeDraft } from './settings-save/store.js';
import { collectPlatformDraft } from './settings-save/platform.js';
import { collectAppearanceDraft, collectOneBotDraft } from './settings-save/system.js';

function collectConfigDraft() {
  if (arguments[0] === 'graduation-capability') return 'bounded-v1';
  let keyIntent;
  const c = state.config;
  const { val, chk } = createDraftReaders();
  const sec = state.settingsSection || 'api';

  const patch = {};

  if (sec === 'mcp') {
    collectMcpDraft({ patch, c, chk, $$, clampInt, parseJsonField });
  } else if (sec === 'knowledge') {
    collectKnowledgeDraft({ patch, c, val, chk, clampInt });
  } else if (sec === 'moderation') {
    collectModerationDraft({ patch, c, val, chk, parseList });
  }
  if (sec === 'messageTypes') {
    collectMessageTypesDraft({ patch, c, val, chk, intKeepPositive });
  }
  if (sec === 'mute') {
    collectMuteDraft({ patch, c, val, chk, intKeepPositive });
  }
  if (sec === 'token-saver') {
    collectTokenSaverDraft({ patch, c, $ });
  }
  if (sec === 'time-control') {
    collectTimeControlDraft({ patch, chk, state });
  }
  if (sec === 'memory') collectMemoryDraft({ patch, c, val, chk, memThreshold, intKeepPositive });
  if (sec === 'experiments') {
    collectExperimentsDraft({ patch, c, chk, identityPilotSettingsPatch });
    // 固化可能已提交而响应尚未到达。仍持有原快照时，其他保存不能夹带旧固化位。
    for (const key of state.graduationRows?.get(c) || []) {
      if (!patch[key]) continue;
      const { enabled, ownerUin } = patch[key];
      if (enabled === (c[key]?.enabled === true)) delete patch[key];
      else patch[key] = { enabled, ...(key === 'incidentPilot' && enabled && ownerUin ? { ownerUin } : {}) };
    }
  }
  if (sec === 'groupGame') {
    collectGroupGameDraft({ patch, c, val, chk, clampInt, pickedSessionValues, numKeep });
  }
  if (sec === 'reminders') {
    collectRemindersDraft({ patch, c, chk });
  }
  if (sec === 'life-feed') {
    collectLifeFeedDraft({ patch, c, val, chk, $, pickedSessionValues, intKeep, intKeepPositive });
  }
  if (sec === 'moments') {
    collectMomentsDraft({
      patch, c, val, chk, dailyWriterPatch, $$, clampInt, parseList, pickedSessionValues, intKeep,
      intKeepPositive
    });
  }
  if (sec === 'qzone-interactions') {
    collectQzoneDraft({ patch, c, val, chk, clampInt, intKeepPositive });
  }
  if (sec === 'api') {
    collectModelDraft({
      patch, c, val, chk, $, clampInt, hasOwnPrice, hostOfUrl, mulOf, state, numKeep, reviewInputError
    });
    collectFallbackModelDraft({ patch, c, val, chk, hostOfUrl, enteredCredential, reviewInputError });
    keyIntent = collectProviderKeyDraft({ patch, c, val, enteredCredential, reviewInputError });
  }
  if (sec === 'asr') {
    collectSpeechRecognitionDraft({
      patch, c, val, chk, ASR_SERVICES, asrHostOf, normalizeAsrMax, enteredCredential, intKeepPositive,
      reviewInputError
    });
    collectSpeechSynthesisDraft({ patch, c, val, chk, enteredCredential, intKeepPositive });
    collectImageGenerationDraft({
      patch, c, val, chk, normalizeImageGenMax, enteredCredential, numKeep, reviewInputError
    });
  }
  if (sec === 'search') {
    collectSearchDraft({ patch, c, val, chk, enteredCredential, intKeepPositive });
  }
  if (sec === 'persona') {
    collectPersonaDraft({ patch, c, val, $$, state, buildPerChatPatch, currentPersonaId });
  }
  if (sec === 'allow') {
    collectAccessListsDraft({ patch, c, val, $, parseList });
  }
  if (sec === 'chat') {
    // 切换版本时旧状态模块可能仍在。只读核对未改动的原表，不授权写回。
    const parseGroupOverrideDraft = state.groupOverrides?.parseGroupOverrideDraft || ((field, kind) => {
      const saved = kind === 'tier' ? c.store?.groupSliderPos : c.conversation?.groupModes;
      if (saved && typeof saved === 'object' && !Array.isArray(saved) && field?.value === JSON.stringify(saved)) return { ...saved };
      throw new Error('分群设置组件已更新，请保留改动，刷新后再试。');
    });
    collectConversationDraft({ patch, c, val, chk, $, parseGroupOverrideDraft, clampInt, numKeep, intKeep, intKeepPositive });
    collectDeliveryDraft({ patch, c, val, chk, clampInt, numKeep });
    collectProactiveDraft({ patch, c, val, chk, $$, numKeep, intKeepPositive, isClock });
    collectHumanizeDraft({ patch, c, val, chk, numKeep, intKeepPositive, isClock });
    collectStickerDraft({
      patch, c, val, chk, $, normalizeStickerCollectMax, normalizeStickerMax, intKeepPositive
    });
    collectStoreDraft({
      patch, c, val, chk, $, parseGroupOverrideDraft, IO_PROFILES, clampInt, sliderToTierUI, numKeep, intKeepPositive
    });
    collectFailureNoticeDraft({ patch, c, val, chk, intKeepPositive });
  }

  // 「平台能力」页的保存块（2026-10-07 复审 P1）：这些控件只由这个分区渲染，
  // 而这段装配原来挂在 chat 分区里 —— 在平台页点保存时 sec === 'platform'，
  // 连进去的机会都没有：patch 是空的、界面却提示"已保存"，开关只能手改 config.json 才生效。
  // 今后这个页面的任何新开关都必须进这个块。
  if (sec === 'platform') {
    collectPlatformDraft({
      patch, c, val, chk, state, ALL_GATE_KEYS, QUOTA_ROWS, gateCheckboxId, gateDefaultOn,
      privateFileMaxKiBValue, numKeep
    });
  }
  if (sec === 'desktop' || sec === 'appearance') {
    collectAppearanceDraft({ patch, c, val, chk, currentAppearance, appearancePatch });
  }
  if (sec === 'onebot') {
    collectOneBotDraft({ patch, c, val, chk, clampInt, enteredCredential });
  }

  return { section: sec, patch, ...(keyIntent ? { keyIntent } : {}) };
}

async function saveConfig({ quiet = false } = {}) {
  if (state.settingsSection === 'chat' && !state.groupOverrides?.parseGroupOverrideDraft) {
    throw new Error('分群设置组件已更新，请保留改动，刷新后再试。');
  }
  // Secondary actions never submit reviewed drafts silently.
  if (supportsConfigReview(state.settingsSection || 'api')) {
    if (state.settingsDirty) throw new Error('请先检查并保存当前分区的改动。');
    return null;
  }
  if (state.settingsSection === 'time-control') captureTimeControlRule();
  const body = JSON.stringify(collectConfigDraft().patch);
  const { ownConfigWrite, protectCredentialDraft, protectMemoryDraft } = createDraftReaders();
  if (['onebot', 'search'].includes(state.settingsSection) && (!protectCredentialDraft || !api.commitCredential)) throw new Error('页面已更新，请保留草稿并刷新。');
  const credential = protectCredentialDraft?.(state, api, enteredCredential);
  if (!ownConfigWrite || (state.settingsSection === 'memory' && !protectMemoryDraft)) throw new Error('页面资源刚刚更新，请保留改动，刷新后再试。');
  if (api.protection !== 'scoped-v1') throw new Error('页面版本已变化，请保留草稿并刷新后再试。');
  const configSnapshot = state.config;
  const memory = state.settingsSection === 'memory' ? protectMemoryDraft(state, api, body) : null;
  const owner = ownConfigWrite(state, body, collectConfigDraft, $, configRevision);
  const post = (path, payload = body) => api(path, { configSnapshot, credentialForm: credential?.form, method: 'POST', body: payload });
  let data;
  try {
    try {
      if (memory) data = { config: await api.saveScoped(configSnapshot, 'notes', memory.patch) };
      else data = credential ? await api.commitCredential(post, credential.verify) : await post('/api/config');
    } catch (error) {
      if (memory || credential || error?.code !== 'CONFIG_CONFLICT' || quiet) throw error;
      owner.check();
      const choice = await askConfigConflict(error.data?.configConflict);
      owner.check();
      if (choice === 'reload') {
        await post('/api/config/reload', '{}');
        owner.check();
        window.location.reload();
        return null;
      }
      if (choice !== 'overwrite') throw error;
      data = await post('/api/config?force=1');
    }
    owner.check(undefined, data);
    memory?.verify(data.config);
    credential?.verify(data);
  } catch (error) {
    if (error?.code !== 'SETTINGS_SUPERSEDED') owner.check(error);
    throw error;
  } finally {
    owner.release();
  }
  const form = state.credentialForm;
  if (memory || form && form.config === configSnapshot && form.epoch === state.settingsFormEpoch && form.section === state.settingsSection
    && ['onebot', 'search'].includes(form.section) && (api.deviceReady?.(data.config, 'keys') || api.deviceReady?.(data.config, 'search'))) {
    state.credentialForm = { ...form, config: data.config, revision: api.configRevision(data.config) };
  }
  state.config = data.config;
  if (credential) enteredCredential.resetDeviceKeys?.();
  // 保存成功（含 quiet 的开关/预览类保存）就清掉"有未保存改动"：否则实验功能等入口
  // 存完仍显示未保存，切换分区/离开设置时会误弹确认，用户学会无脑点确认后真改动也拦不住。
  state.settingsDirty = false;
  syncSettingsSaveBar();
  // 按群覆盖草稿作废：下次渲染从刚保存的配置重新克隆。不清的话，若别的标签页/直连 API
  // 改过 perGroup，本页再用陈旧草稿提交就会整体覆盖回去（__replace__ 是整表替换，2026-10-07 审计 P3）。
  state.platformPerGroupDraft = undefined;
  // 「平台能力」页的右列（工具清单 + "当前用量 x / 上限 y"）是**渲染时**拉的：保存后不重拉
  // 就会一直挂着旧上限，看起来像"改了没生效"（2026-10-07 用户实测反馈）。
  if (state.settingsSection === 'platform') void hydratePlatformGates();
  state.thinkingTouched = false;
  state.thinkingTouchedHost = '';
  // 思考区（摘要/提示/段位）跟着新配置立即刷新——否则"改了但摘要还是旧值"（2026-09-27 实测）。
  if (document.getElementById('thinking-seg-slot')) {
    syncThinkingUi($('#cfg-baseurl')?.value || state.config?.api?.baseUrl || '');
  }
  syncGraduatedFeatureNavigation(state.config);
  if (!quiet) setStatusLabel('#model-label', `模型：${state.config.api.model || '未设置'}`);
  return data;
}

export { collectConfigDraft, saveConfig };
