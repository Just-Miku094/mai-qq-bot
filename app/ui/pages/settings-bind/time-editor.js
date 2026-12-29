'use strict';

function bindScheduleEditor({
  $, state, renderTimeRuleEditor, loadTimeControlStatus, updateTimeControlLiveState,
  captureTimeControlRule
}) {
  const editor = $('#tc-rule-editor');
  const redraw = () => { editor.innerHTML = renderTimeRuleEditor(); updateTimeControlLiveState(); };
  $('#tc-enabled').addEventListener('change', (event) => {
    state.timeControlDraft.enabled = event.target.checked;
  });
  $('#tc-target').addEventListener('change', (event) => {
    captureTimeControlRule();
    state.timeControlTarget = event.target.value;
    redraw();
  });
  editor.addEventListener('change', (event) => {
    captureTimeControlRule();
    if (event.target.id === 'tc-mode') redraw();
  });
  editor.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    captureTimeControlRule();
    const rule = state.timeControlTarget
      ? state.timeControlDraft.overrides[state.timeControlTarget] : state.timeControlDraft.schedule;
    if (button.id === 'tc-add' && rule.windows.length < 32) {
      rule.windows.push({ days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '24:00' });
    } else if (button.classList.contains('tc-remove')) rule.windows.splice(Number(button.dataset.index), 1);
    redraw();
  });
  loadTimeControlStatus();
}

export { bindScheduleEditor };
