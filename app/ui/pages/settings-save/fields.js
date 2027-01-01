'use strict';

/**
 * 数字控件的取值：**显式的 0 要留住**。
 *
 * 原来这几处写的是 `Number(val('#x', c.x)) || 默认值`，而 `Number('0')` 是 0（假值）——
 * 于是用户把「批次间隔」填 0（不要等待）、「触发概率」填 0（从不主动开口）、「温度」填 0
 * （贪心解码）保存后，存回去的却是 1200 / 0.25 / 0.8，界面上看着像"没保存"。
 * 这几个控件的 min 本来就写着 0，0 是文档化的合法值（2026-10-08 审查）。
 *
 * 语义：清空 / 非法 → 保持原值（再退回 fallback，与 memThreshold 的口径一致）；
 *       合法值 → 按 [min,max] 收口。
 */
function numKeep(raw, current, min, max, fallback) {
  const text = String(raw ?? '').trim();
  const n = text === '' ? NaN : Number(text);
  if (!Number.isFinite(n)) {
    const keep = Number(current);
    return Number.isFinite(keep) ? Math.min(max, Math.max(min, keep)) : fallback;
  }
  return Math.min(max, Math.max(min, n));
}

/** 整数版 numKeep：清空/非法保持原值，避免 clampInt('') 把空串夹成最小值。 */
function intKeep(raw, current, min, max, fallback) {
  return Math.round(numKeep(raw, current, min, max, fallback));
}

/** 只接受正数的整数项：存量 0/负数按运行期的“回默认”口径处理，而不是把 0 当有效值。 */
function intKeepPositive(raw, current, min, max, fallback) {
  const base = Number(current);
  return intKeep(raw, Number.isFinite(base) && base > 0 ? base : fallback, min, max, fallback);
}

/** 主动发言时段：HH:MM；结束允许 24:00（表示到当天结束）。 */
function isClock(value, { end = false } = {}) {
  const text = String(value ?? '').trim();
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) return true;
  return end && text === '24:00';
}

function parseJsonField(raw, fallback, label) {
  const text = String(raw ?? '').trim();
  if (!text) return fallback;
  try { return JSON.parse(text); } catch { throw new Error(`${label} 不是合法 JSON`); }
}

function reviewInputError(text) {
  return Object.assign(new Error(text), { reviewHint: text });
}

function createDraftReaders() {
  // 只在当前区块的元素存在时才读取，避免“每个区块保存时读取其他区块元素”导致的 null 报错。
  const el = (sel) => document.querySelector(sel);
  const val = (sel, fallback = '') => {
    const node = el(sel);
    return node ? node.value : fallback;
  };
  const chk = (sel, fallback = false) => {
    const node = el(sel);
    return node ? node.checked : fallback;
  };
  return { val, chk, ownConfigWrite, protectCredentialDraft, protectMemoryDraft };
}

function protectMemoryDraft(state, api, body) {
  const form = state.credentialForm;
  const patch = JSON.parse(body);
  const current = () => state.tab === 'settings' && state.credentialForm === form
    && form?.section === 'memory' && form.config === state.config && form.epoch === state.settingsFormEpoch
    && form.revision && form.revision === api.configRevision?.(form.config) && api.deviceReady?.(form.config, 'notes');
  if (!current() || !api.saveScoped) throw new Error('配置已变化，请保留记忆草稿并刷新。');
  function verify(config) {
    if (!current() || Object.keys(patch.memory).some(key =>
      JSON.stringify(config?.memory?.[key]) !== JSON.stringify(patch.memory[key]))) {
      throw new Error('记忆设置读回不一致，请保留草稿并刷新核对。');
    }
  }
  return { patch, verify };
}

// Only a successful commit by this form can adopt its returned revision.
// A changed target, an old bundle or an incomplete response keeps the draft local.
function protectCredentialDraft(state, api, enteredCredential) {
  const section = state.settingsSection;
  if (section !== 'onebot' && section !== 'search') return null;
  const key = section === 'onebot' ? 'onebot' : 'webSearch';
  const form = state.credentialForm;
  const current = () => state.tab === 'settings' && state.settingsSection === section
    && form && state.credentialForm === form && form.config === state.config && form.section === section
    && form.epoch === state.settingsFormEpoch && form.revision && form.revision === api.configRevision?.(form.config)
    && api.deviceReady?.(form.config, 'keys') === true && enteredCredential.deviceKeys === 1;
  if (!current()) throw new Error('配置或页面已变化，请保留草稿并刷新核对。');
  function verify(data) {
    const config = data?.config;
    const safe = config?.[key];
    if (!current() || data?.ok !== true || api.deviceReady?.(config, 'keys') !== true
      || !safe || typeof safe !== 'object' || Array.isArray(safe)
      || (key === 'onebot' && (typeof safe.wsUrl !== 'string' || typeof safe.httpUrl !== 'string'))
      || (key === 'webSearch' && typeof safe.provider !== 'string')) {
      throw new Error('未能核实保存结果，请保留草稿并刷新核对。');
    }
  }
  return { form, verify };
}

// 只在本次请求存活期间比较提交体。时间规则的采集会写草稿，复核直接读控件。
function ownConfigWrite(state, body, collect, $, configRevision) {
  const schedule = () => state.settingsSection === 'time-control'
    ? JSON.stringify([state.timeControlTarget, ...Array.from(document.querySelectorAll('#tc-mode, .tc-window input'),
      node => [node.value, node.checked])]) : '';
  if (state.settingsSaving?.()) {
    throw Object.assign(new Error('当前草稿正在保存。'), { code: 'SETTINGS_PENDING' });
  }
  state.settingsSaveEpoch++;
  if (!state.settingsScope) throw new Error('页面资源刚刚更新，请保留改动，刷新后再试。');
  const owner = state.settingsScope();
  const time = schedule();
  const controls = () => Array.from(document.querySelectorAll('#settings-form input[type="checkbox"]'));
  const experiments = state.settingsSection === 'experiments' && {
    controls: controls(), revision: configRevision(state.config)
  };
  function validExperimentReceipt(receipt) {
    const config = receipt?.config;
    if (!config || typeof config !== 'object' || Array.isArray(config) || receipt.ok === false) return false;
    return Object.keys(JSON.parse(body)).every(key => typeof config[key]?.enabled === 'boolean');
  }
  function matches() {
    if (!owner.current()) return false;
    if (experiments) {
      const now = controls();
      if (experiments.revision !== configRevision(state.config) || now.length !== experiments.controls.length
          || now.some((node, i) => node !== experiments.controls[i])) return false;
    }
    try { return time === schedule() && body === JSON.stringify(collect().patch); }
    catch { return false; }
  }
  state.settingsSaving = matches;
  return {
    check(cause, receipt) {
      if (matches()) {
        if (experiments && arguments.length === 2 && !validExperimentReceipt(receipt)) {
          throw new Error('未收到有效配置，请核对保存结果。');
        }
        return;
      }
      // 静默开关有独立提示位，旧请求不得在新表单内插入提示。
      if (experiments) throw Object.assign(new Error('草稿已变化，请核对。'), { code: 'SETTINGS_SUPERSEDED', cause });
      const bar = $('#settings-form .save-bar');
      if (bar && state.tab === 'settings' && !$('#cfg-save-stale')) {
        const note = document.createElement('p');
        note.id = 'cfg-save-stale';
        note.setAttribute('role', 'status');
        note.textContent = '之前的保存可能已生效。当前草稿已保留，请核对后按需重读配置。';
        bar.before(note);
      }
      throw Object.assign(new Error('草稿已变化，请核对。'), { code: 'SETTINGS_SUPERSEDED' });
    },
    release() {
      if (state.settingsSaving === matches) state.settingsSaving = null;
    }
  };
}

export { numKeep, intKeep, intKeepPositive, isClock, parseJsonField, reviewInputError, createDraftReaders };
