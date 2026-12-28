// 计费行显隐与按模型、渠道预填价格。
import { $, esc } from '../core/dom.js';

/** 计费方式切换时：包月只显示"金额"，token 只显示三档单价。 */
function refreshPriceFields() {
  const billing = String($('#price-dialog-billing')?.value || 'token');
  const flatRow = $('#price-dialog-flat-row');
  for (const id of ['#price-dialog-token-row', '#price-dialog-token-row-2', '#price-dialog-token-row-3']) {
    const el = $(id);
    if (el) el.hidden = billing === 'flat';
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

/**
 * 打开「给这个模型定价」弹窗。
 * 渠道下拉：当前渠道（默认）→ 全部渠道 → 配置里已出现过的渠道。
 * 预填当前生效价；保存只写这一条（官方表不动）。
 */
function showPriceEditor(model, vendor, { state, effectivePriceFor, syncPriceDialogBilling }) {
  const dlg = $('#price-dialog');
  if (!dlg) return;
  const cfg = state.config || {};
  const api = cfg.api || {};
  const customMap = api.modelPrices || {};
  const currentVendor = String(vendor || state.modelPrices?.currentVendor || '');
  const modelId = String(model || api.model || '').trim();
  state.priceDialogState = { model: modelId, vendor: currentVendor };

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

  const eff = effectivePriceFor(modelId, currentVendor);
  for (const [id, value] of [['#price-dialog-in', eff.in], ['#price-dialog-out', eff.out], ['#price-dialog-cached', eff.cached]]) {
    const el = $(id);
    if (el) el.value = Number(value) || 0;
  }
  const billingSel = $('#price-dialog-billing');
  if (billingSel) billingSel.value = eff.billing === 'flat' ? 'flat' : (eff.billing === 'none' ? 'none' : 'token');
  const amountEl = $('#price-dialog-amount');
  if (amountEl) amountEl.value = Number(eff.amount) || '';
  const periodEl = $('#price-dialog-period');
  if (periodEl) periodEl.value = eff.period === 'day' ? 'day' : 'month';
  syncPriceDialogBilling();

  const title = $('#price-dialog-title');
  if (title) title.textContent = modelId ? `给「${modelId}」定价` : '给模型定价';
  const sub = $('#price-dialog-sub');
  if (sub) {
    sub.textContent = eff.kind === 'unpriced'
      ? '这个模型现在没有价（成本算 0）。填一条只影响它，官方价格表不会被改动。'
      : `当前生效价来自：${eff.via || eff.source}。保存后这条价优先于官方价。`;
  }
  const result = $('#price-dialog-result');
  if (result) { result.textContent = ''; result.className = 'control-result muted'; }
  const delBtn = $('#price-dialog-delete');
  if (delBtn) delBtn.hidden = !((eff.source === 'channel' || eff.source === 'custom'));
  if (!dlg.open) dlg.showModal();
}

export { refreshPriceFields, showPriceEditor };
