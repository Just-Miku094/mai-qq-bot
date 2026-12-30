'use strict';

function bindSectionSaveButton({
  loadSettings, refreshStatus, renderSettings, bindSettingsSaveBarExtra, syncSettingsSaveBar,
  syncClampedInputs, $, state, flushPersonaSectionEdit, syncPersonaButtons, collectConfigDraft,
  saveConfig, bindConfigReview, supportsConfigReview, bindMagpieBridgeEvents,
  hydrateExtensionStatus, startListPoller
}) {
  // 保存当前区块设置（通用保存按钮）。只有当前区块的字段才会被读取，不会 null 报错。
  const saveCfgBtn = $('#save-cfg-btn');
  if (saveCfgBtn && supportsConfigReview(state.settingsSection || 'api')) {
    bindConfigReview(saveCfgBtn, collectConfigDraft, renderSettings);
  } else if (saveCfgBtn) saveCfgBtn.addEventListener('click', async () => {
    // 人设页的分节编辑框不是唯一数据源：#cfg-roletext 才是。保存前先把正在编辑的
    // 那一节落回草稿，否则"边编辑边点保存"会存下旧正文（界面还提示"已保存"）。
    if (flushPersonaSectionEdit()) {
      state.personaEditNote = '';
      syncPersonaButtons(); bindMagpieBridgeEvents({ loadSettings });
    }
    const owner = state.settingsScope();
    try {
      const receipt = await owner.start(saveConfig());
      if (!receipt || !owner.accept(receipt)) return;
      const res = $('#cfg-save-result');
      res.textContent = '已保存 ✓';
      res.title = res.textContent;   // 胶囊里的状态行会省略，完整文案挂在 title 上
      res.classList.remove('saved-flash');
      void res.offsetWidth;
      res.classList.add('saved-flash');
      // 回填被夹过的字段（服务端存下来的值可能与框里显示的不一样）
      syncClampedInputs();
      // 回填会补发 input 事件，清"未保存"必须放在它之后。
      state.settingsDirty = false;
      syncSettingsSaveBar();
      // 保存成功后，人设页那条"还没生效"的提示就没意义了，清掉它
      if (state.settingsSection === 'persona') {
        state.personaEditNote = '';
        const note = $('#persona-edit-note');
        if (note) note.textContent = '';
      }
      const refreshed = state.settingsScope();
      refreshStatus().then(() => {
        if (!refreshed.current()) return;
        // 省 Token 的"实际生效值"表按 /api/status 渲染：保存后要等状态回来再重画一次。
        if (state.settingsSection !== 'token-saver') return;
        const section = state.settingsSection;
        renderSettings();
        // 重画会换掉"已保存 ✓"节点，这里补写一次。
        if (state.settingsSection !== section) return;
        const again = $('#cfg-save-result');
        if (again) {
          again.textContent = '已保存 ✓';
          again.title = again.textContent;
          again.classList.remove('saved-flash');
          void again.offsetWidth;
          again.classList.add('saved-flash');
        }
      }).catch(() => {});
      startListPoller();   // 刷新间隔可能刚被改过，用新值重启轮询
      if (['knowledge', 'memes'].includes(state.settingsSection)) void hydrateExtensionStatus();
    } catch (e) {
      if (!owner.current() || ['SETTINGS_SUPERSEDED', 'SETTINGS_PENDING'].includes(e.code)) return;
      const res = $('#cfg-save-result');
      res.textContent = `保存失败：${e.message}`;
      res.title = res.textContent;
    }
  });

  bindSettingsSaveBarExtra(renderSettings);
}

export { bindSectionSaveButton };
