// 表单布局与脏状态监听。复用原表单节点，避免重绘时重复绑定。
import { $ } from '../core/dom.js';

/**
 * 把一个分区的 `<h3>` 组包成卡片。只改外层结构，不动任何 id/控件：
 * 设置页的保存与大量事件都按 id 查找，包一层不影响它们；动态重画也每次重新包。
 */
function cardifySettings(box) {
  const children = [...box.children];
  let card = null;
  for (const node of children) {
    // 分卡后卡片自带 16px 间距；旧分隔线留在 DOM 会再叠 22px×2（上下文分层上方实测 61px）。
    if (node.classList.contains('settings-divider')) { node.remove(); card = null; continue; }
    if (node.classList.contains('save-bar')) { card = null; continue; }
    // 平台能力/时间控制等分区自己就是 <section>（甚至已有 .plat-card 卡片样式）：
    // 再包一层会变成卡片套卡片。h3 在里层，交给原样式。
    if (node.tagName === 'SECTION') {
      card = null;
      continue;
    }
    if (node.tagName === 'H3') {
      card = document.createElement('section');
      card.className = 'settings-card';
      node.replaceWith(card);
      card.appendChild(node);
      continue;
    }
    if (!card) {
      card = document.createElement('section');
      card.className = 'settings-card settings-card-intro';
      node.replaceWith(card);
      card.appendChild(node);
      continue;
    }
    card.appendChild(node);
  }
  box.querySelectorAll('.settings-divider').forEach((node) => node.remove());
}

/** 单勾选 + 单标签的行改成右侧开关；多选列表/带额外说明的行保持原样。 */
function markSwitchRows(box) {
  for (const row of box.querySelectorAll('.checkbox-row')) {
    const inputs = row.querySelectorAll('input[type=checkbox]');
    const labels = row.querySelectorAll(':scope > label');
    if (inputs.length === 1 && labels.length === 1 && row.children.length === 2) {
      row.classList.add('switch-row');
    }
  }
}

/** 任意输入变化 → 保存条显示"有未保存改动"；只绑一次（#settings-form 本身不随 innerHTML 替换）。 */
function bindDirtyTracking(state, syncSettingsSaveBar, ownsDraft) {
  const box = $('#settings-form');
  if (!box || box.dataset.dirtyBound === '1') return;
  box.dataset.dirtyBound = '1';
  const mark = (event) => {
    if (event.target.closest('#model-replacement-editor, #maibot-patchbay, #cfg-poursound, #cfg-pourvolume')) return;
    event.target.experimentBeforeEdit?.(event.type, state.settingsDirty);
    state.settingsEditEpoch++;
    state.settingsDirty = true;
    syncSettingsSaveBar();
  };
  box.addEventListener('input', mark, true);
  box.addEventListener('change', mark, true);
  if (ownsDraft !== 'recoverable' || !state.settingsScope || !state.settingsRecovery) protectLegacySettingsEntry();
}

// 回退时页面前半段可能已取到新版，不能假设入口能识别保护协议。
// 与 app-startup 的反方向保护必须各自可用，不引入旧版本不存在的模块。
function protectLegacySettingsEntry() {
  const form = $('#settings-form');
  if (!form || form.dataset.settingsReadOnly) return;
  form.dataset.settingsReadOnly = '1';
  const block = event => {
    const buttons = '#save-cfg-btn,#reload-cfg-btn,#price-feed-refresh-btn,#daily-moments-preview-btn,' +
      '#daily-moments-run-btn,#moment-publish-draft,#moment-reconcile,#qzi-run-feed-btn,#qzi-run-reply-btn';
    const toggles = '#cfg-identity-pilot-enabled,#cfg-auto-friend-enabled,#cfg-slang-pilot-enabled,' +
      '#cfg-incident-pilot-enabled,#cfg-living-memory-enabled';
    if (!event.target.closest(event.type === 'click' ? buttons + ',' + toggles : toggles)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const hint = $('#cfg-save-result');
    if (hint) hint.textContent = hint.title = '页面组件版本不一致，未提交。请记下改动后刷新。';
  };
  form.addEventListener('click', block, true);
  form.addEventListener('change', block, true);
}

export { cardifySettings, markSwitchRows, bindDirtyTracking };
