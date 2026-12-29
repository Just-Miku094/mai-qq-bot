'use strict';

function bindPersonaLibraryActions({
  loadSettings, api, askForConfirmation, $, state, applyPersonaDraft, currentPersonaId,
  openPersonaCreateModal, savedPersonaId, syncPersonaButtons
}) {
  const newPersonaBtn = $('#new-persona-btn');
  if (newPersonaBtn) newPersonaBtn.addEventListener('click', () => openPersonaCreateModal());
  const delPersonaBtn = $('#del-persona-btn');
  if (delPersonaBtn) delPersonaBtn.addEventListener('click', async () => {
    const id = currentPersonaId();
    if (!id.startsWith('custom_')) return;
    const tpl = state.personaTemplates[id];
    if (!tpl) return;
    // 正在用的正文是"拷进配置的快照"，删卡不会把它一起删掉 —— 用着这张卡时先把这层说破，
    // 否则"删了卡以为就换人设了"（2026-10-12 用户反馈）。
    const wasInUse = savedPersonaId() === id;
    const NL = String.fromCharCode(10);
    if (!await askForConfirmation(`确定删除自定义人设「${tpl.name}」？`
      + (wasInUse
        ? NL + NL + '注意：机器人正在用的就是这张卡 —— 删除只是把卡从库里移走，它还会继续用这份正文；要真正换掉，删完点最底下的「保存设置」。'
        : ''))) return;
    try {
      await api(`/api/persona-templates/${id}`, { method: 'DELETE', body: '{}' });
    } catch (e) {
      $('#persona-pick-hint').textContent = `删除失败：${e.message}`;
      return;
    }
    // 删除已经成功；后面的刷新/回填失败**不能**再报"删除失败"（2026-10-09 审查：
    // loadSettings 失败时 personaTemplates 会是空对象，applyPersonaDraft(undefined) 抛
    // TypeError 被同一个 catch 吞掉 → 界面弹"删除失败"，而库里其实已经删掉了）。
    try {
      await loadSettings();
      const fallback = state.personaTemplates.xiaojingyu;
      if (fallback) applyPersonaDraft(fallback, 'xiaojingyu');
      if (wasInUse) {
        $('#persona-pick-hint').textContent = '已删除。机器人仍在用被删卡的那份正文 —— 点最底下的「保存设置」'
          + '换成默认卡（想用别的卡先在卡库点一张），换完建议再点一次「换人设后清空交接」。';
      }
    } catch (e) {
      $('#persona-pick-hint').textContent = `已删除，但人设卡刷新失败：${e.message}`;
    }
  });
  syncPersonaButtons();
}

export { bindPersonaLibraryActions };
