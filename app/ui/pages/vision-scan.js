// 点击只授权本页已保存的一个模型。轮询使用任务回执，绝不采信目录中的旧结果。
import { api } from '../core/api.js';
import { askForConfirmation } from '../core/dom-util.js';
import { $ } from '../core/dom.js';
import { state } from '../core/state.js';

const visionWait = ms => new Promise(resolve => setTimeout(resolve, ms));
const visionRefresh = '服务或页面已变化，请保留草稿并刷新后再扫描。';
const visionFailed = '未能核实本次扫描结果，请刷新核对。';

function visionOwner(button) {
  const form = state.credentialForm;
  const snapshot = form?.config;
  const providerId = snapshot?.api?.provider;
  const model = snapshot?.api?.model;
  const page = $('#cfg-apikey')?.providerOwner;
  const catalog = Array.isArray(state.providers) ? state.providers : [];
  const provider = catalog.find(p => p?.id === providerId);
  const address = provider?.baseURL;
  const version = form?.revision;
  const scope = state.settingsScope?.();
  const note = $('#vision-scan-result');
  const valid = text => typeof text === 'string' && text.length && text.trim() === text && !text.includes('|||');
  function current() {
    return scope?.current() && form && form === state.credentialForm && form.epoch === state.settingsFormEpoch
      && state.tab === 'settings' && state.settingsSection === 'api' && form.section === 'api'
      && button === $('#vision-scan-btn') && note && note === $('#vision-scan-result')
      && snapshot === state.config && snapshot?.api?.provider === providerId && snapshot?.api?.model === model
      && valid(providerId) && valid(model) && $('#cfg-model')?.value === model
      && version && version === form.revision && api.configRevision?.(snapshot) === version
      && api.deviceReady?.(snapshot, 'vision') === true && api.visionTask === 1
      && !state.settingsSaving?.() && !state.settingsDirty && !state.providerCatalogUnavailable
      && page && page === $('#cfg-apikey')?.providerOwner && page.savedTarget()
      && catalog === state.providers && provider && catalog.filter(p => p?.id === providerId).length === 1
      && catalog.includes(provider) && address && provider.baseURL === address && provider.hasKey === true
      && Array.isArray(provider.models) && provider.models.filter(m => m === model).length === 1;
  }
  if (!current()) return null;
  let action;
  try { action = page.begin(button); } catch { return null; }
  if (!action) return null;
  const owns = () => {
    try { return current() && action.current() && !action.body.apiKey; }
    catch { return false; }
  };
  return { owns, action, form, snapshot, providerId, model, note };
}

function applyVisionReceipt(owner, data) {
  const { providerId, model, action, snapshot, form } = owner;
  const key = providerId + '|||' + model;
  const row = data.results?.[key];
  if (data.status !== 'done' || data.scanning !== false || !row || Object.keys(data.results).length !== 1
    || row.providerId !== providerId || row.model !== model || row.source !== 'probe'
    || !['vision', 'no-vision'].includes(row.verdict)) return false;
  const before = form.revision;
  action.acceptProbe?.(data);
  const after = api.configRevision(snapshot);
  if (!after || before === after || form.revision !== after) return false;
  snapshot.modelVision = { ...snapshot.modelVision, [key]: row };
  state.visionResults = { ...state.visionResults, [key]: row };
  state.visionScanning = false;
  const yes = row.verdict === 'vision';
  const hint = $('#model-vision-hint');
  if (hint) hint.textContent = yes ? '✅ 当前模型支持图片输入' : '🚫 当前模型不支持图片输入';
  const switchHint = $('#vision-switch-hint');
  if (switchHint) switchHint.textContent = yes ? '' : '此模型不支持图片输入';
  return true;
}

async function runVisionScan(button) {
  const owner = visionOwner(button);
  if (!owner) {
    const note = $('#vision-scan-result');
    if (note) note.textContent = state.settingsDirty ? '请先保存或放弃模型设置改动，再扫描。' : visionRefresh;
    return;
  }
  const { owns, action, providerId, model, snapshot, note } = owner;
  // Editing can release the control and start a new task before this poll returns.
  button.visionOwner = owner;
  try {
    if (!owns()) { note.textContent = visionRefresh; return; }
    if (!await askForConfirmation(`会向「${providerId}」的已保存模型「${model}」发送 1 次图片探测请求，可能产生少量费用。确定扫描？`)) return;
    if (!owns()) return;
    button.textContent = '扫描中…';
    note.textContent = '正在扫描…';
    const ticket = await api('/api/vision/scan', {
      method: 'POST', configSnapshot: snapshot,
      body: JSON.stringify({ providerIds: [providerId], models: [model] })
    });
    if (!owns()) return;
    const id = ticket?.taskId;
    if (ticket?.ok !== true || ticket.started !== true || ticket.total !== 1
        || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
      note.textContent = visionFailed;
      return;
    }
    for (let i = 0; i < 80; i++) {
      await visionWait(1500);
      if (!owns()) return;
      const data = await api('/api/vision/results?taskId=' + encodeURIComponent(id),
        { configSnapshot: snapshot, cache: 'no-store' });
      if (!owns()) return;
      if (data?.ok !== true || data.taskId !== id || data.total !== 1) break;
      if (data.status === 'running' && data.scanning === true) {
        if (i === 79) { note.textContent = '扫描仍在后台进行，稍后请刷新核对。'; return; }
        continue;
      }
      if (applyVisionReceipt(owner, data)) { note.textContent = '扫描完成。'; return; }
      break;
    }
    note.textContent = visionFailed;
  } catch (error) {
    if (owns()) note.textContent = error?.status === 409 ? visionRefresh : visionFailed;
  } finally {
    if (button.visionOwner === owner) {
      if (note === $('#vision-scan-result') && note.textContent === '正在扫描…' && !owns()) note.textContent = '';
      delete button.visionOwner;
    }
    action.finish();
  }
}

document.addEventListener('click', event => {
  const button = event.target?.closest?.('#vision-scan-btn');
  if (!button || button.disabled) return;
  event.preventDefault();
  void runVisionScan(button);
});
