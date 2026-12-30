'use strict';

function bindExperimentActions({
  renderSettings, switchTab, requestExperimentOwnerUin, $, state,
  loadExperimentalFeatureStatuses, cancelLivingMemoryGraduation, launchExperimentalFeature,
  saveConfig
}) {
  if ((state.settingsSection || 'api') === 'experiments') {
    loadExperimentalFeatureStatuses();
    $('#lm-open-console')?.addEventListener('click', () => switchTab('living-memory'));
    $('#lm-ungraduate')?.addEventListener('click', () => cancelLivingMemoryGraduation().catch(() => {}));
    Object.entries({ '#launch-identity-feature': 'identity', '#launch-auto-friend-feature': 'auto-friend', '#launch-slang-feature': 'slang', '#launch-incident-feature': 'incidents', '#launch-living-memory-feature': 'living-memory' }).forEach(([selector, feature]) => {
      $(selector)?.addEventListener('click', () =>
        launchExperimentalFeature(feature).catch(() => {}));
    });
    ['#cfg-identity-pilot-enabled', '#cfg-auto-friend-enabled', '#cfg-slang-pilot-enabled', '#cfg-incident-pilot-enabled', '#cfg-living-memory-enabled'].forEach((selector) => {
      const toggle = $(selector);
      toggle?.addEventListener('change', async () => {
        const owner = state.settingsScope();
        if (selector === '#cfg-auto-friend-enabled' && toggle.checked) {
          const identityToggle = $('#cfg-identity-pilot-enabled');
          if (identityToggle) identityToggle.checked = true;
        }
        if (selector === '#cfg-identity-pilot-enabled' && !toggle.checked) {
          const friendToggle = $('#cfg-auto-friend-enabled');
          if (friendToggle) friendToggle.checked = false;
        }
        if (selector === '#cfg-incident-pilot-enabled' && toggle.checked) {
          let ownerUin = String(state.config?.incidentPilot?.ownerUin || '').trim();
          const ownerAllowed = state.config?.allowAllWhenEmpty === true
            || (state.config?.allow?.private || []).map(String).includes(ownerUin);
          if (!/^\d{5,15}$/.test(ownerUin) || !ownerAllowed) {
            ownerUin = await requestExperimentOwnerUin('incidents', ownerUin);
            if (!owner.current()) return;
            if (!ownerUin) {
              toggle.checked = false;
              return;
            }
            state.config.incidentPilot = {
              ...(state.config.incidentPilot || {}),
              ownerUin
            };
          }
        }
        if (selector === '#cfg-living-memory-enabled') state.config.livingMemory = { ...(state.config.livingMemory || {}), enabled: toggle.checked === true };
        toggle.disabled = true;
        const result = $('#experiment-launch-result');
        if (result) result.textContent = '保存中…';
        try {
          if (!owner.accept(await owner.start(saveConfig({ quiet: true })))) return;
          if (selector === '#cfg-living-memory-enabled') { // 原地更新，避免整页重渲染让卡片闪一下
            toggle.disabled = false; if (result) result.textContent = '已保存';
            void loadExperimentalFeatureStatuses(); return;
          }
          renderSettings();
        } catch (error) {
          if (!owner.current() || ['SETTINGS_SUPERSEDED', 'SETTINGS_PENDING'].includes(error.code)) return;
          toggle.checked = !toggle.checked;
          if (selector === '#cfg-living-memory-enabled' && state.config?.livingMemory) state.config.livingMemory = { ...state.config.livingMemory, enabled: toggle.checked === true };
          toggle.disabled = false;
          if (result) result.textContent = `保存失败：${error.message}`;
        } finally {
          toggle.disabled = false;
        }
      });
    });
  }
}

export { bindExperimentActions };
