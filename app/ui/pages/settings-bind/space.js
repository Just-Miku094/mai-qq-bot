'use strict';

function bindSpaceRuns({
  api, QZONE_RUN_LABELS, askForConfirmation, $, $$, state, loadQzoneInteractionStatus,
  saveConfig
}) {
  if ((state.settingsSection || 'api') === 'qzone-interactions') {
    loadQzoneInteractionStatus();
    const runInteractions = async (kind) => {
      const owner = state.settingsScope();
      let refresh = false;
      const label = kind === 'feed' ? '阅览好友动态并允许模型点赞或评论' : '检查新评论并允许模型回复';
      if (!await askForConfirmation(`确认立即${label}？`)) return;
      if (!owner.current()) return;
      const buttons = $$('#qzi-run-feed-btn,#qzi-run-reply-btn');
      const result = $('#qzi-action-result');
      buttons.forEach((button) => { button.disabled = true; });
      result.textContent = '执行中…';
      try {
        if (!owner.accept(await owner.start(saveConfig({ quiet: true })))) return;
        refresh = true;
        const response = await api('/api/qzone-interactions/run', {
          method: 'POST',
          body: JSON.stringify({ kind, confirm: true })
        });
        if (!owner.current()) return;
        const run = response.run || {};
        result.textContent = `${QZONE_RUN_LABELS[run.status] || run.status || '完成'}：动态 ${Number(run.selectedFeeds) || 0}，回复 ${Number(run.selectedReplies) || 0}`;
      } catch (error) {
        if (!owner.current() || ['SETTINGS_SUPERSEDED', 'SETTINGS_PENDING'].includes(error.code)) return;
        result.textContent = `执行失败：${error.message}`;
      } finally {
        buttons.forEach((button) => { button.disabled = false; });
        if (refresh && owner.current()) await loadQzoneInteractionStatus();
      }
    };
    $('#qzi-run-feed-btn')?.addEventListener('click', () => runInteractions('feed'));
    $('#qzi-run-reply-btn')?.addEventListener('click', () => runInteractions('reply'));
  }
}

export { bindSpaceRuns };
