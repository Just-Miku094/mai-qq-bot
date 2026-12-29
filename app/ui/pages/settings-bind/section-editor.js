'use strict';

function bindPersonaSectionControls({
  $, state, flushPersonaSectionEdit, replacePersonaSectionBody, personaBaseCardId,
  personaSectionBody, syncPersonaButtons
}) {
  // 正文视图：点小节标题折叠/展开；小节上的「编辑/保存本节/取消/恢复本节」按钮优先处理
  const personaView = $('#persona-card-view');
  if (personaView) {
    personaView.addEventListener('click', (event) => {
      const roleBox = $('#cfg-roletext');
      const button = event.target?.closest?.('button');
      const buttonIsAction = button && (button.classList.contains('pd-sec-edit')
        || button.classList.contains('pd-sec-save')
        || button.classList.contains('pd-sec-cancel')
        || button.classList.contains('pd-sec-revert'));
      if (buttonIsAction && roleBox) {
        const idx = Number(button.closest('.pd-sec')?.dataset?.sec);
        if (!Number.isFinite(idx)) return;
        const baseTpl = state.personaTemplates[personaBaseCardId()];
        if (button.classList.contains('pd-sec-edit')) {
          // 全文编辑框和分节编辑框只留一个：开了分节就把「编辑全文」收起来
          const rawField = $('#persona-raw-field');
          if (rawField) {
            rawField.classList.add('hidden');
            const toggle = $('#toggle-persona-edit');
            if (toggle) toggle.textContent = '编辑全文';
          }
          // 切到另一节继续编辑时，先把当前这节未保存的改动落回草稿，别让输入白白丢掉
          if (flushPersonaSectionEdit()) {
            state.personaEditNote = '上一节已更新（还没生效）：确认无误后点底部那条「保存设置」。';
          }
          state.personaEditingSection = state.personaEditingSection === idx ? -1 : idx;
        } else if (button.classList.contains('pd-sec-save')) {
          const box = personaView.querySelector(`.pd-edit-text[data-sec="${idx}"]`);
          if (box) {
            roleBox.value = replacePersonaSectionBody(roleBox.value, idx, box.value);
            state.personaEditingSection = -1;
            // 刚保存的这一节保持展开：别让它立刻折回去，看起来像"没保存上"
            state.personaCollapsedSections.delete(idx);
            state.personaEditNote = '这一节已更新（还没生效）：确认无误后点底部那条「保存设置」。';
          }
        } else if (button.classList.contains('pd-sec-cancel')) {
          state.personaEditingSection = -1;
        } else if (button.classList.contains('pd-sec-revert')) {
          // 先落回正在编辑的那一节（可能是另一节），再恢复本节
          const flushed = flushPersonaSectionEdit();
          if (baseTpl?.builtin) {
            roleBox.value = replacePersonaSectionBody(roleBox.value, idx, personaSectionBody(baseTpl.text, idx));
            state.personaEditingSection = -1;
            state.personaCollapsedSections.delete(idx);
            state.personaEditNote = `${flushed ? '上一节已更新；' : ''}这一节已恢复成卡文件「${baseTpl.name}」里的写法（还没生效）：记得点底部的「保存设置」。`;
          }
        }
        syncPersonaButtons();
        return;
      }
      const head = event.target?.closest?.('.pd-sec-head');
      const sec = head?.closest?.('.pd-sec');
      if (!sec) return;
      const idx = Number(sec.dataset.sec);
      if (!Number.isFinite(idx)) return;
      // 正在编辑的那节不许收起：一收起就会重画视图，输入框里没保存的字会丢
      if (idx === state.personaEditingSection) return;
      // 收起/展开会重画整个视图（viewKey 里含折叠集合）：先把正在编辑的另一节落回草稿，
      // 否则它的输入框会被按旧正文重建 —— 刚敲的字静默消失
      flushPersonaSectionEdit();
      if (state.personaCollapsedSections.has(idx)) state.personaCollapsedSections.delete(idx);
      else state.personaCollapsedSections.add(idx);
      syncPersonaButtons();
    });
  }
}

export { bindPersonaSectionControls };
