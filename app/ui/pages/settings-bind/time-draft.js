'use strict';

function readActiveSchedule({ $, $$, state }) {
  const mode = $('#tc-mode')?.value;
  if (!mode || !state.timeControlDraft) return;
  const key = state.timeControlTarget;
  const old = key ? state.timeControlDraft.overrides[key] : state.timeControlDraft.schedule;
  const windows = $('#tc-windows') ? $$('.tc-window').map((row) => ({
    days: $$('input[data-day]:checked', row).map((input) => Number(input.dataset.day)),
    start: $('.tc-start', row).value,
    end: $('.tc-end', row).value.trim()
  })) : (old?.windows || []);
  if (key) {
    if (mode === 'inherit') delete state.timeControlDraft.overrides[key];
    else state.timeControlDraft.overrides[key] = { mode, windows };
  } else state.timeControlDraft.schedule = { mode, windows };
}

export { readActiveSchedule };
