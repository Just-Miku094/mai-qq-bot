'use strict';

function bindPersonaHandoffReset({ api, askForConfirmation, $, flushPersonaSectionEdit, personaDraftDirty }) {
  // 换卡后"断奶"：清掉各群的会话交接与线程状态（不动聊天记录与记忆）
  const resetHandoffBtn = $('#persona-reset-handoff-btn');
  if (resetHandoffBtn) resetHandoffBtn.addEventListener('click', async () => {
    // 分节编辑框里的字还没落回 #cfg-roletext，先冲一次 —— 逐节编辑是主路径，漏了它
    // 下面这层判定读到的是旧正文，等于守卫白做（2026-10-12 独立审查）。
    flushPersonaSectionEdit();
    // 草稿还没保存就先拦：交接清了、人设没换，机器人还是原来的人设，看着像"清了个寂寞"
    //（用户反馈的"清空之后还是之前的人设"多半就卡在这一步，2026-10-12）。
    if (personaDraftDirty()) {
      const text = '人设改动还没保存：先点页面最底下的「保存设置」，再点「换人设后清空交接」。'
        + '现在清的话只会清掉它的工作备注，机器人还是原来的人设。';
      const hint = $('#persona-reset-handoff-hint');
      if (hint) hint.textContent = text;
      alert(text);
      return;
    }
    const NL = String.fromCharCode(10);
    const confirmed = await askForConfirmation(
      '清空所有群的【上次会话交接】并关闭进行中的对话线程？' + NL + NL
      + '· 不删聊天记录、不删记忆（只清"交接"与线程状态）' + NL
      + '· 换完角色卡后点它，可以避免它继续沿用上一张卡的口癖与自称'
    );
    if (!confirmed) return;
    resetHandoffBtn.disabled = true;
    try {
      const res = await api('/api/persona/reset-handoffs', { method: 'POST', body: JSON.stringify({ confirm: true }) });
      const hint = $('#persona-reset-handoff-hint');
      // 有在途运行时要如实提示：那一轮结束时会把换卡前的交接写回（后端在 note 里写明了）。
      const activeNote = res.note ? ` ${res.note}` : '';
      if (hint) hint.textContent = `已清空 ${res.chats || 0} 个群的交接（关闭了 ${res.threadsClosed || 0} 个进行中的线程）。${activeNote}`;
    } catch (error) {
      const hint = $('#persona-reset-handoff-hint');
      if (hint) hint.textContent = `清空失败：${error?.message ?? error}`;
    } finally {
      resetHandoffBtn.disabled = false;
    }
  });
}

export { bindPersonaHandoffReset };
