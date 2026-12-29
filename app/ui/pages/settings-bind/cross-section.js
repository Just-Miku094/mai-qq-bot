'use strict';

function bindSharedSectionActions({
  api, askForConfirmation, $, state, bindAdminBriefingRunButton, loadGroupGameView,
  loadRemindersView, renderSessionPicker
}) {
  const digestRunBtn = $('#digest-run-btn');
  if (digestRunBtn && !digestRunBtn.dataset.bound) {
    digestRunBtn.dataset.bound = '1';
    digestRunBtn.addEventListener('click', async () => {
      const out = $('#digest-run-result');
      if (out) out.textContent = '生成中…（先保存设置再试跑）';
      try {
        const r = await api('/api/group-digest/run', { method: 'POST' });
        if (!out) return;
        if (r.skipped === 'no-chats') out.textContent = '没有配置群（chats 为空）';
        else if (r.skipped === 'already-running') out.textContent = '正在跑，稍等';
        else out.textContent = JSON.stringify(r.results || r).slice(0, 220);
      } catch (e) { if (out) out.textContent = `失败：${e.message}`; }
    });
  }
  bindAdminBriefingRunButton();
  // 这三处按设计只发群，allowFriends:false；选择在弹窗里完成，群再多也不撑高页面。
  renderSessionPicker('cfg-game-chats-box', state.config?.groupGame?.chats || [], { allowFriends: false, title: '允许开局的群' });
  renderSessionPicker('cfg-digest-chats-box', state.config?.groupDigest?.chats || [], { allowFriends: false, title: '群日报发到哪些群' });
  renderSessionPicker('cfg-briefing-chats-box', state.config?.adminBriefing?.chats || [], { allowFriends: false, title: '早报汇报哪些群' });
  // 定时提醒页：列表加载 + 取消按钮（事件挂在列表容器上做委托，行是动态渲染的）
  const pendBox = $('#reminders-pending');
  if (pendBox && !pendBox.dataset.bound) {
    pendBox.dataset.bound = '1';
    pendBox.addEventListener('click', async (e) => {
      const btn = e.target?.closest?.('.reminder-cancel-btn');
      if (!btn) return;
      const row = btn.closest('.reminder-row');
      if (!row) return;
      btn.disabled = true;
      try {
        await api('/api/reminders/cancel', { method: 'POST', body: JSON.stringify({ id: row.dataset.id, chatKey: row.dataset.chatkey }) });
        await loadRemindersView();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '重试';
        if ($('#reminders-pending')) $('#reminders-pending').title = String(err?.message || err).slice(0, 120);
      }
    });
  }
  if ($('#settings-reminders')) {
    loadRemindersView();
    const refreshBtn = $('#reminders-refresh-btn');
    if (refreshBtn && !refreshBtn.dataset.bound) {
      refreshBtn.dataset.bound = '1';
      refreshBtn.addEventListener('click', loadRemindersView);
    }
  }
  // 群游戏「正在进行的局」：进这一页拉一次，刷新与结束按钮都在这里绑
  if ($('#gg-running')) {
    loadGroupGameView();
    const ggRefresh = $('#gg-refresh-btn');
    if (ggRefresh && !ggRefresh.dataset.bound) {
      ggRefresh.dataset.bound = '1';
      ggRefresh.addEventListener('click', loadGroupGameView);
    }
    const ggBox = $('#gg-running');
    if (ggBox && !ggBox.dataset.bound) {
      ggBox.dataset.bound = '1';
      ggBox.addEventListener('click', async (e) => {
        const btn = e.target?.closest?.('.gg-stop-btn');
        if (!btn) return;
        const row = btn.closest('.gg-row');
        if (!row) return;
        if (!await askForConfirmation('结束这一局？会往群里发一句"游戏到此为止"（身份与进行中的行动一并作废）。')) return;
        btn.disabled = true;
        btn.textContent = '结束中…';
        try {
          await api('/api/group-game/stop', { method: 'POST', body: JSON.stringify({ chatKey: row.dataset.chatkey }) });
          await loadGroupGameView();
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '重试';
          ggBox.title = String(err?.message || err).slice(0, 120);
        }
      });
    }
  }
}

export { bindSharedSectionActions };
