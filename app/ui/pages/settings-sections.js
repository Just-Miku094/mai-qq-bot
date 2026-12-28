// 分区按需渲染。未知分区沿用模型表单，保存条在分区内容之后。
import { iconSvg } from '../core/icons.js';

function settingsSectionHtml(c, {
  renderExperimentalSettingsSection, state, renderChatSection, renderDailyMomentsSection,
  renderGroupGameSection, renderQzoneInteractionSection, renderRemindersSection,
  renderPersonaSection, renderLifeFeedSection, renderPlatformSection, renderAppearanceBlock,
  supportsConfigReview, renderAsrSection, renderKnowledgeSection, renderMcpSection,
  renderMemesSection, renderModerationSection, renderApiSection, renderSearchSection,
  renderMemorySettingsSection, renderTimeControlSection, renderAllowSection,
  renderMessageTypesSection, renderMuteSection, renderTokenSaverSection, renderDesktopSection,
  renderOnebotSection
}) {
  const sec = state.settingsSection || 'api';
  const sections = {
    api: () => renderApiSection(c),
    search: () => renderSearchSection(c),
    asr: () => renderAsrSection(c),
    memory: () => renderMemorySettingsSection(c),
    experiments: () => renderExperimentalSettingsSection(c),
    groupGame: () => renderGroupGameSection(c),
    moments: () => renderDailyMomentsSection(c),
    reminders: () => renderRemindersSection(c),
    'qzone-interactions': () => renderQzoneInteractionSection(c),
    'life-feed': () => renderLifeFeedSection(c),
    'time-control': () => renderTimeControlSection(c),
    'token-saver': () => renderTokenSaverSection(c),
    persona: () => renderPersonaSection(c),
    allow: () => renderAllowSection(c),
    chat: () => renderChatSection(c),
    messageTypes: () => renderMessageTypesSection(c),
    mute: () => renderMuteSection(c),
    platform: () => renderPlatformSection(c),
    mcp: () => renderMcpSection(c),
    knowledge: () => renderKnowledgeSection(c),
    memes: () => renderMemesSection(c),
    moderation: () => renderModerationSection(c),
    appearance: () => renderAppearanceBlock(c),
    desktop: () => renderDesktopSection(c),
    onebot: () => renderOnebotSection(c)
  };
  const render = sections[sec] || sections.api;
  // 保存条放在内容**末尾**并 sticky 贴底：长页面（人设页能滚好几屏）里从顶部就能看到它，
  // 一直悬在视口底部，滚到底时正好落在内容末尾。以前它渲染在最前面，既不悬浮又容易
  // 和分区里自己的保存按钮撞车（人设页就多过一个"保存人设修改"，其实调的是同一个保存）。
  return `
    ${render()}
    <div class="save-bar" data-dirty="${state.settingsDirty ? '1' : '0'}">
      <span id="cfg-sync-pill" class="save-bar-sync">${state.settingsDirty ? '' : '已同步生效配置'}</span><span id="cfg-dirty-note" class="muted">${state.settingsDirty ? '有未保存改动' : ''}</span><span id="cfg-save-result" class="muted" role="status"></span>
      <button type="button" class="btn btn-small" id="reload-cfg-btn" title="从服务器重新读取磁盘生效配置">${iconSvg('refresh', { size: 14 })}<span>重读配置</span></button>
      <button type="button" class="btn btn-small" id="discard-cfg-btn" ${state.settingsDirty ? '' : 'disabled'} title="放弃本页未保存的编辑">${iconSvg('undo', { size: 14 })}<span>放弃改动</span></button>
      <button type="button" class="btn btn-primary" id="save-cfg-btn" title="${supportsConfigReview(sec) ? '先检查影响，再确认保存' : '直接保存，此分区暂不支持预检'}">${supportsConfigReview(sec) ? '检查变更' : '保存设置'}</button>
    </div>`;
}

export { settingsSectionHtml };
