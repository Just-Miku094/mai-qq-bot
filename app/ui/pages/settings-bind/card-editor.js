'use strict';

function bindPersonaTextActions({
  $, state, defaultPersonaFold, flushPersonaSectionEdit, parsePersonaCard, personaBaseCardId,
  syncPersonaButtons
}) {
  // 整张卡恢复成卡文件原文（手改乱了就用它撤回）—— 同样按草稿那张卡
  const restoreBtn = $('#restore-persona-btn');
  if (restoreBtn) restoreBtn.addEventListener('click', () => {
    flushPersonaSectionEdit();
    const baseTpl = state.personaTemplates[personaBaseCardId()];
    const roleBox = $('#cfg-roletext');
    if (!baseTpl?.builtin || !roleBox) return;
    roleBox.value = baseTpl.text;
    state.personaEditingSection = -1;
    state.personaCollapsedSections = defaultPersonaFold(baseTpl.text);
    state.personaEditNote = `正文已恢复成卡文件「${baseTpl.name}」的原文（还没生效）：点底部的「保存设置」确认。`;
    syncPersonaButtons();
  });
  const expandBtn = $('#persona-expand-btn');
  if (expandBtn) expandBtn.addEventListener('click', () => {
    // 折叠会重画视图：先把正在编辑的那节落回草稿，否则输入框里的字会没
    flushPersonaSectionEdit();
    const total = parsePersonaCard($('#cfg-roletext')?.value || '').sections.length;
    // 只要还有展开的就全收，全收了就全展 —— 一个按钮两种状态，省一个开关
    if (state.personaCollapsedSections.size < total) {
      state.personaCollapsedSections = new Set(Array.from({ length: total }, (_, i) => i));
      expandBtn.textContent = '全部展开';
    } else {
      state.personaCollapsedSections = new Set();
      expandBtn.textContent = '全部收起';
    }
    syncPersonaButtons();
  });
  // 「编辑全文」：平时看分节视图（逐节可编辑），点它才露出整段原文 textarea
  const editToggle = $('#toggle-persona-edit');
  if (editToggle) editToggle.addEventListener('click', () => {
    const field = $('#persona-raw-field');
    if (!field) return;
    const collapsed = field.classList.toggle('hidden');
    if (!collapsed) {
      // 开整段编辑前，先把分节编辑框里的内容落回草稿，并收起它（两种编辑框只留一个）
      flushPersonaSectionEdit();
      state.personaEditingSection = -1;
      syncPersonaButtons();
      editToggle.textContent = '收起全文编辑';
      $('#cfg-roletext')?.focus();
    } else {
      editToggle.textContent = '编辑全文';
    }
  });
  // 附加规则的示例标签：点一下追加到 textarea（已经写过就不重复加）
  const ruleChips = $('#persona-rule-chips');
  if (ruleChips) ruleChips.addEventListener('click', (event) => {
    const chip = event.target?.closest?.('.rule-chip');
    const rule = chip?.dataset?.rule;
    const box = $('#cfg-customrules');
    if (!rule || !box) return;
    if (String(box.value).includes(rule)) return;
    box.value = box.value.trim() ? `${box.value.replace(/\s+$/, '')}\n${rule}` : rule;
    syncPersonaButtons();
  });
}

export { bindPersonaTextActions };
