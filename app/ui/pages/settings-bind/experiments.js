'use strict';

function experimentOwnerAllowed(config, value) {
  return /^\d{5,15}$/.test(value) && (config?.allowAllWhenEmpty === true
    || (config?.allow?.private || []).map(String).includes(value));
}

function bindExperimentSwitch(selector, {
  $, state, configRevision, requestExperimentOwnerUin, saveConfig,
  syncSettingsSaveBar, loadExperimentalFeatureStatuses, renderSettings
}) {
  const toggle = $(selector);
  if (!toggle || toggle.disabled) return;
  const incident = selector === '#cfg-incident-pilot-enabled';
  const form = $('#settings-form');
  const epoch = state.settingsFormEpoch;
  const mounted = () => state.settingsSection === 'experiments' && state.tab === 'settings'
    && state.settingsFormEpoch === epoch && $('#settings-form') === form && $(selector) === toggle;
  const initial = toggle.checked;
  let previous = initial;
  let pending;
  let edit = 0;
  let confirmed;
  // input 和 change 都由表单捕获，恢复时只用本次输入之前的脏状态。
  toggle.experimentBeforeEdit = (type, dirty) => {
    if (type === 'input' || !pending) pending = { dirty, checked: previous };
    edit++;
    confirmed = null;
  };
  if (incident) toggle.experimentDraftOwner = () => {
    const saved = String(state.config?.incidentPilot?.ownerUin || '').trim();
    if (experimentOwnerAllowed(state.config, saved)) return saved;
    if (confirmed?.valid() && experimentOwnerAllowed(state.config, confirmed.value)) return confirmed.value;
    if (initial && state.config.incidentPilot?.enabled) return '';
    throw new Error('请先关闭异常处理，再重新开启并确认管理员。');
  };

  toggle.addEventListener('change', async () => {
    if (!mounted() || toggle.disabled) return;
    const before = pending || { dirty: state.settingsDirty, checked: previous };
    pending = null;
    const intent = previous = toggle.checked;
    const id = ++edit;
    const config = state.config;
    const revision = configRevision(config);
    const owner = state.settingsScope();
    const sameField = () => mounted() && id === edit && intent === toggle.checked
      && state.config === config && revision === configRevision(config);
    const snapshot = Array.from(form.querySelectorAll('input[type="checkbox"]'), node => [node, node.checked]);
    const unchanged = () => snapshot.every(([node, checked]) => form.contains(node) && node.checked === checked);
    const resultNode = () => $('#experiment-launch-result') || $('#cfg-save-result');
    const result = resultNode();
    const show = text => {
      if (result && result === resultNode()) result.textContent = result.title = text;
    };
    let serial = state.settingsSaveEpoch;
    function restore() {
      const clean = !before.dirty && owner.current() && unchanged();
      toggle.checked = previous = before.checked;
      confirmed = null;
      if (clean) {
        state.settingsDirty = false;
        syncSettingsSaveBar();
      }
    }

    if (incident && intent) {
      const saved = String(config?.incidentPilot?.ownerUin || '').trim();
      if (!experimentOwnerAllowed(config, saved)) {
        const value = await requestExperimentOwnerUin('incidents', saved);
        if (!sameField() || serial !== state.settingsSaveEpoch) return;
        if (!experimentOwnerAllowed(config, value)) {
          restore();
          return;
        }
        confirmed = { value, valid: sameField };
        if (!owner.current() || !unchanged()) return;
      }
    }
    toggle.disabled = true;
    show('保存中…');
    const busy = result?.firstChild;
    try {
      const request = owner.start(saveConfig({ quiet: true }));
      serial = state.settingsSaveEpoch;
      const receipt = await request;
      if (!owner.accept(receipt) || !mounted() || id !== edit || intent !== toggle.checked) return;
      confirmed = null;
      if (selector === '#cfg-living-memory-enabled') {
        show('已保存');
        void loadExperimentalFeatureStatuses();
      } else renderSettings();
    } catch (error) {
      if (!sameField() || serial !== state.settingsSaveEpoch || error?.code === 'SETTINGS_PENDING') return;
      const stale = error?.code === 'SETTINGS_SUPERSEDED';
      const failure = stale ? error.cause : error;
      const conflict = failure?.code === 'CONFIG_CONFLICT' || failure?.status === 409;
      const rejected = !conflict && failure?.data?.committed !== true && (failure?.data?.committed === false
        || [400, 401, 403, 422].includes(failure?.status));
      // 其他字段更新不妨碍恢复本开关，但不能清脏或覆盖新提示。
      if (rejected) restore();
      if (!stale && owner.current()) {
        show(rejected ? '保存失败，已恢复开关。'
          : conflict ? '配置冲突，已保留草稿，请核对后再保存。' : '保存结果未知，已保留草稿，请核对当前配置。');
      }
    } finally {
      if (mounted()) {
        toggle.disabled = false;
        // 过期时只撤走自己的等待文案，不能清掉后来的提示。
        if (busy && result === resultNode() && result.firstChild === busy && result.textContent === '保存中…') {
          show('');
        }
      }
    }
  });
}

function bindExperimentActions(deps) {
  const { switchTab, $, state, loadExperimentalFeatureStatuses } = deps;
  if (state.settingsSection !== 'experiments') return;
  loadExperimentalFeatureStatuses();
  const ready = state.experimentRead?.epoch === state.settingsFormEpoch
    && $('#experiment-launch-result')?.dataset.draftGuard === 'bounded-v1';
  const launchExperimentalFeature = ready ? deps.launchExperimentalFeature : () => {};
  const cancelLivingMemoryGraduation = ready ? deps.cancelLivingMemoryGraduation : () => {};
  $('#lm-open-console')?.addEventListener('click', () => switchTab('living-memory'));
  function graduate(button, feature) {
    // 任一端仍是旧版时不调用旧的无保护入口。
    if (launchExperimentalFeature.length !== 2 || cancelLivingMemoryGraduation.length !== 1) {
      const node = $('#experiment-launch-result');
      if (node) node.textContent = '页面组件已更新，请保留改动并刷新后再试。';
      return;
    }
    const source = { button, revision: deps.configRevision };
    const request = feature ? launchExperimentalFeature(feature, source) : cancelLivingMemoryGraduation(source);
    request.catch(() => {});
  }
  $('#lm-ungraduate')?.addEventListener('click', event => graduate(event.currentTarget));
  Object.entries({ '#launch-identity-feature': 'identity', '#launch-incident-feature': 'incidents', '#launch-living-memory-feature': 'living-memory' }).forEach(([selector, feature]) => {
    $(selector)?.addEventListener('click', event => graduate(event.currentTarget, feature));
  });
  for (const selector of ['#cfg-identity-pilot-enabled', '#cfg-incident-pilot-enabled', '#cfg-living-memory-enabled']) {
    bindExperimentSwitch(selector, deps);
  }
}

export { bindExperimentActions };
