// 时间控制草稿只在配置对象更换时重建。
import { TIME_DAYS, TIME_RULE_LABELS } from '../core/constants.js';
import { esc } from '../core/dom.js';

function timeControlHtml(c, state, timeControlTargetOptions, renderTimeRuleEditor) {
  if (state.timeControlConfig !== c) {
    state.timeControlConfig = c;
    state.timeControlDraft = structuredClone(c.timeControl || {
      enabled: false, schedule: { mode: 'deepseek-offpeak', windows: [] }, overrides: {}
    });
  }
  state.timeControlTarget ||= '';
  return `
    <section class="time-control-settings">
      <h3>时间控制</h3>
      <div class="checkbox-row">
        <input type="checkbox" id="tc-enabled" ${state.timeControlDraft.enabled ? 'checked' : ''} />
        <label for="tc-enabled">启用时间控制</label>
      </div>
      <div class="time-control-summary">
        <span>Asia/Shanghai · UTC+8</span><span id="tc-live-state"></span>
      </div>
      <div class="field"><label for="tc-target">配置对象</label>
        <select id="tc-target">${timeControlTargetOptions()}</select>
      </div>
      <div id="tc-rule-editor">${renderTimeRuleEditor()}</div>
      <div class="time-control-summary" id="tc-next-change"></div>
    </section>`;
}

function timeRuleHtml(state) {
  const draft = state.timeControlDraft;
  const key = state.timeControlTarget;
  const rule = key ? draft.overrides[key] || { mode: 'inherit', windows: [] } : draft.schedule;
  const modes = key ? Object.keys(TIME_RULE_LABELS) : Object.keys(TIME_RULE_LABELS).filter((mode) => mode !== 'inherit');
  const preset = rule.mode === 'deepseek-offpeak' ? `
    <dl class="time-control-preset">
      <dt>周一至周五</dt><dd>00:00–09:00 / 12:00–14:00 / 18:00–24:00</dd>
      <dt>周六、周日</dt><dd>全天</dd>
    </dl>` : '';
  return `
    <div class="field"><label for="tc-mode">活跃规则</label>
      <select id="tc-mode">${modes.map((mode) =>
        `<option value="${mode}" ${rule.mode === mode ? 'selected' : ''}>${TIME_RULE_LABELS[mode]}</option>`
      ).join('')}</select>
    </div>
    ${preset}
    ${rule.mode === 'custom' ? `
      <div id="tc-windows">
        ${(rule.windows || []).map((window, index) => `
          <div class="tc-window" data-index="${index}">
            <div class="tc-days">${TIME_DAYS.map((label, i) =>
              `<label><input type="checkbox" data-day="${i + 1}" ${(window.days || []).includes(i + 1) ? 'checked' : ''} />${label}</label>`
            ).join('')}</div>
            <div class="field"><label>开始</label><input class="tc-start" type="time" value="${esc(window.start)}" /></div>
            <div class="field"><label>结束</label><input class="tc-end" type="text" inputmode="numeric" value="${esc(window.end)}" placeholder="24:00" /></div>
            <button type="button" class="icon-btn tc-remove" data-index="${index}" title="删除时间段" aria-label="删除时间段">×</button>
          </div>`).join('')}
      </div>
      <button type="button" class="icon-btn" id="tc-add" title="添加时间段" aria-label="添加时间段">+</button>
    ` : ''}`;
}

export { timeControlHtml, timeRuleHtml };
