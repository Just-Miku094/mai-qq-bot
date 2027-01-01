// 计费行显隐与按模型、渠道预填价格。
import { api } from '../core/api.js';
import { $, esc } from '../core/dom.js';

/** 计费方式切换时：包月只显示"金额"，token 只显示三档单价。 */
function refreshPriceFields() {
  const billing = String($('#price-dialog-billing')?.value || 'token');
  const flatRow = $('#price-dialog-flat-row');
  for (const id of ['#price-dialog-token-row', '#price-dialog-token-row-2', '#price-dialog-token-row-3']) {
    const el = $(id);
    if (el) el.hidden = billing !== 'token';
  }
  if (flatRow) flatRow.hidden = billing !== 'flat';
  const hint = $('#price-dialog-hint');
  if (hint) {
    hint.textContent = billing === 'flat'
      ? '包月/订阅：这些调用不按 token 计价，面板把它作为固定支出单列（不计入按量成本）。'
      : billing === 'none'
        ? '本地/自建模型：只统计 token，不计费（也不再算"未定价"）。'
        : '只写这一条价：同一个模型在不同渠道可以分别定价；官方价格表不会被改动，用量页会立刻按新价重算。';
  }
}

// 配置对象、版本、页面和同版本的价格表共同决定编辑权。切回同一模型也不能重用旧窗口。
function priceEditScope(state) {
  const { config, modelPrices, tab, usageView, usageRange, settingsSection, settingsFormEpoch } = state;
  const revision = api.configRevision?.(config);
  const model = config?.api?.model;
  const vendor = modelPrices?.currentVendor;
  const current = () => tab === state.tab && config === state.config && modelPrices === state.modelPrices
    && revision === api.configRevision?.(config) && model === config?.api?.model && vendor === modelPrices?.currentVendor
    && (tab === 'usage'
      ? state.usageView === usageView && state.usageRange === usageRange && usageView?.config === config
      : tab === 'settings' && state.settingsSection === settingsSection && state.settingsFormEpoch === settingsFormEpoch);
  const ready = (action = 'prices') => Boolean(current() && revision && api.deviceReady?.(config, action)
    && api.pricesMatch?.(config, modelPrices) && (action !== 'prices' || (api.saveScoped && api.readPrices)));
  return { config, modelPrices, model, vendor, revision, current, ready };
}

/**
 * 打开「给这个模型定价」弹窗。
 * 渠道下拉：当前渠道（默认）→ 全部渠道 → 配置里已出现过的渠道。
 * 预填当前生效价；保存只写这一条（官方表不动）。
 */
function showPriceEditor(model, vendor, { state, effectivePriceFor, syncPriceDialogBilling }) {
  const dlg = $('#price-dialog');
  if (!dlg || dlg.dataset.closing === '1') return;
  const scope = priceEditScope(state);
  const customMap = scope.config?.api?.modelPrices || {};
  const currentVendor = String(vendor || state.modelPrices?.currentVendor || '');
  const modelId = String(model || scope.model || '').trim();
  const st = state.priceDialogState = { model: modelId, scope, dlg, edit: 0 };

  const channels = new Set();
  for (const key of Object.keys(customMap)) {
    const i = key.indexOf('：');
    if (i > 0) channels.add(key.slice(0, i));
  }
  if (currentVendor) channels.delete(currentVendor);
  const options = [];
  if (currentVendor) options.push({ value: currentVendor, label: `当前渠道（${currentVendor}）` });
  options.push({ value: '', label: '全部渠道（不分渠道）' });
  for (const v of [...channels].sort()) options.push({ value: v, label: v });
  const select = $('#price-dialog-channel');
  if (select) {
    select.innerHTML = options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
    select.value = currentVendor;
  }

  const title = $('#price-dialog-title');
  if (title) title.textContent = modelId ? `给「${modelId}」定价` : '给模型定价';
  const result = $('#price-dialog-result');
  const del = $('#price-dialog-delete');
  const save = $('#price-dialog-save');
  st.sync = () => {
    const valid = !st.locked && scope.ready() && modelId && !['__replace__', '__proto__', 'constructor', 'prototype'].includes(st.key)
      && select && select.value === st.vendor && options.some(o => o.value === st.vendor);
    if (del) {
      del.hidden = !Object.hasOwn(customMap, st.key);
      del.disabled = !valid || !!st.busy;
    }
    if (save) save.disabled = !valid || !!st.busy;
    if (result && !valid) {
      result.textContent = '价格或配置版本不可用。请保留输入并刷新后重新核对。';
      result.className = 'control-result error';
    }
    return Boolean(valid && !st.busy);
  };
  const edited = () => {
    st.edit++;
    if (st.busy && result) {
      result.textContent = '保存期间又有修改。请保留新输入并刷新核对。';
      result.className = 'control-result error';
    }
  };
  const selectTarget = () => {
    edited();
    st.vendor = String(select?.value || '');
    st.key = st.vendor ? `${st.vendor}：${modelId}` : modelId;
    if (result && !st.busy) { result.textContent = ''; result.className = 'control-result muted'; }
    st.sync();
    if (!scope.current()) return;
    const eff = effectivePriceFor(modelId, st.vendor);
    for (const [id, value] of [['#price-dialog-in', eff.in], ['#price-dialog-out', eff.out], ['#price-dialog-cached', eff.cached]]) {
      const el = $(id);
      if (el) el.value = Number(value) || 0;
    }
    const billing = $('#price-dialog-billing');
    if (billing) billing.value = ['flat', 'none'].includes(eff.billing) ? eff.billing : 'token';
    const amount = $('#price-dialog-amount');
    if (amount) amount.value = Number(eff.amount) || '';
    const period = $('#price-dialog-period');
    if (period) period.value = eff.period === 'day' ? 'day' : 'month';
    syncPriceDialogBilling();
    const sub = $('#price-dialog-sub');
    if (sub) {
      sub.textContent = eff.kind === 'unpriced'
        ? '这个模型现在没有价（成本算 0）。填一条只影响它，官方价格表不会被改动。'
        : `当前生效价来自：${eff.via || eff.source}。保存后这条价优先于官方价。`;
    }
  };
  dlg.oninput = edited;
  dlg.onchange = edited;
  if (select) select.onchange = selectTarget;
  selectTarget();
  if (!dlg.open) dlg.showModal();
}

export { priceEditScope, refreshPriceFields, showPriceEditor };
