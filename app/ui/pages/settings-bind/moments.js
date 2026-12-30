'use strict';

function bindDailyMomentActions({
  bindDailyWriter, api, askForConfirmation, $, $$, state, loadDailyMomentsStatus,
  momentStatusLabel, renderMomentWindowRow, saveConfig
}) {
  if ((state.settingsSection || 'api') === 'moments') {
    loadDailyMomentsStatus();
    bindDailyWriter();
    $('#cfg-moments-schedule-mode')?.addEventListener('change', (event) => {
      const randomMode = event.target.value === 'windows';
      $('#moment-fixed-time').hidden = randomMode;
      $('#moment-random-windows').hidden = !randomMode;
      $('#cfg-moments-catchup-label').textContent = randomMode
        ? '重启后在未结束的范围内补跑' : '服务错过固定时刻后补跑';
    });
    const syncIntervalCustom = () => {
      const wrap = $('#moment-interval-custom-wrap');
      if (wrap) wrap.hidden = $('#cfg-moments-interval')?.value !== 'custom';
    };
    $('#cfg-moments-interval')?.addEventListener('change', syncIntervalCustom);
    syncIntervalCustom();
    const refreshWindowButtons = () => {
      const rows = $$('#moment-window-rows .moment-window-row');
      $('#moment-window-add').disabled = rows.length >= 8;
      rows.forEach((row) => { row.querySelector('.moment-window-remove').disabled = rows.length <= 1; });
    };
    $('#moment-window-add')?.addEventListener('click', () => {
      $('#moment-window-rows').insertAdjacentHTML('beforeend', renderMomentWindowRow({
        start: '18:00', end: '19:00', count: 1
      }));
      refreshWindowButtons();
    });
    $('#moment-window-rows')?.addEventListener('click', (event) => {
      const button = event.target.closest('.moment-window-remove');
      if (button) {
        button.closest('.moment-window-row').remove();
        refreshWindowButtons();
      }
    });
    refreshWindowButtons();
    const runMoments = async (publish) => {
      const owner = state.settingsScope();
      let refresh = false;
      const buttons = $$('#daily-moments-run-btn,#daily-moments-preview-btn,#moment-publish-draft,#moment-reconcile');
      const result = $('#daily-moments-action-result');
      if (publish && !await askForConfirmation('立即重新汇总今天的群聊，并允许模型按决定发布一条说说？如果今天已有发布记录，本次仍会生成并可能再发布一条。')) return;
      if (!owner.current()) return;
      state.currentMomentId = null;
      buttons.forEach((button) => { button.disabled = true; });
      result.textContent = publish ? '正在总结并执行…' : '正在生成预览…';
      try {
        if (!owner.accept(await owner.start(saveConfig({ quiet: true })))) return;
        refresh = true;
        const response = await api('/api/daily-moments/run', {
          method: 'POST',
          body: JSON.stringify({
            publish,
            confirm: publish,
            force: publish,
            confirmDuplicateRisk: publish
          })
        });
        if (!owner.current()) return;
        const record = response.record || {};
        state.currentMomentId = record.id || null;
        result.textContent = response.alreadyAttempted
          ? `未重复发布：${momentStatusLabel(record)}`
          : `${publish ? '执行完成' : '草稿生成完成'}：${momentStatusLabel(record)}${record.tid ? ` · ${record.tid}` : ''}`;
        if (refresh && owner.current()) await loadDailyMomentsStatus();
      } catch (error) {
        if (!owner.current() || ['SETTINGS_SUPERSEDED', 'SETTINGS_PENDING'].includes(error.code)) return;
        result.textContent = `执行失败：${error.message}`;
      } finally {
        buttons.forEach((button) => { button.disabled = false; });
        if (refresh && owner.current()) await loadDailyMomentsStatus();
      }
    };
    $('#daily-moments-preview-btn')?.addEventListener('click', () => runMoments(false));
    $('#daily-moments-run-btn')?.addEventListener('click', () => runMoments(true));
  }
}

export { bindDailyMomentActions };
