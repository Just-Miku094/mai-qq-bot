'use strict';

function bindThinkingFields({ $, hostOfUrl, state, syncThinkingUi }) {
  // 思考模式分段选择：委托到稳定容器（两条档位条随供应商切换会重建，委托保证点击始终有效）。
  // 点段位=显式选择：统一模式下自动取消「跟随默认」；分设模式下两条互不影响。
  const thinkingControls = $('#thinking-controls');
  const thinkingDefaultCb = $('#cfg-thinking-default');
  const thinkingSplitCb = $('#cfg-thinking-split');
  if (thinkingControls) {
    thinkingControls.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.seg-item');
      if (!btn) return;
      const seg = btn.closest('.seg');
      seg?.querySelectorAll('.seg-item').forEach((b) => b.classList.toggle('selected', b === btn));
      if (seg && seg.id === 'thinking-seg' && thinkingDefaultCb && !(thinkingSplitCb && thinkingSplitCb.checked)) {
        thinkingDefaultCb.checked = false;
        seg.classList.remove('dim');
      }
      state.thinkingTouched = true;
      // 记下"动的是哪一家的档位条"：换家后未重新点选时，保存不得把回退显示值物化到新家
      //（审查 2026-09-28）。三个入口（统一条/跟随默认/分设开关）同口径。
      state.thinkingTouchedHost = hostOfUrl($('#cfg-baseurl')?.value || '');
    });
  }
  if (thinkingDefaultCb) {
    thinkingDefaultCb.addEventListener('change', () => {
      const seg = document.getElementById('thinking-seg');
      if (seg) seg.classList.toggle('dim', thinkingDefaultCb.checked);
      state.thinkingTouched = true;
      state.thinkingTouchedHost = hostOfUrl($('#cfg-baseurl')?.value || '');
    });
    // 初始置灰同步不算"用户动过控件"
    const seg0 = document.getElementById('thinking-seg');
    if (seg0) seg0.classList.toggle('dim', thinkingDefaultCb.checked);
  }
  if (thinkingSplitCb) {
    thinkingSplitCb.addEventListener('change', () => {
      state.thinkingTouched = true;
      state.thinkingTouchedHost = hostOfUrl($('#cfg-baseurl')?.value || '');
      // 勾/取消即时重建两条档位条（不用等保存）
      syncThinkingUi($('#cfg-baseurl')?.value || '', undefined, thinkingSplitCb.checked);
    });
  }
  // 地址变化（选预设/手改）→ 思考区立即跟着换家，不用等保存
  const baseUrlInputForThink = $('#cfg-baseurl');
  if (baseUrlInputForThink) baseUrlInputForThink.addEventListener('input', () => syncThinkingUi(baseUrlInputForThink.value));
  // 自定义档位映射：边填边预览（解析失败就按空处理，不打断输入）
  const thinkingParamsInput = $('#cfg-thinking-params');
  if (thinkingParamsInput) thinkingParamsInput.addEventListener('input', () => {
    let parsed;
    try {
      const raw = thinkingParamsInput.value.trim();
      const o = raw ? JSON.parse(raw) : {};
      parsed = (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
    } catch { parsed = {}; }
    syncThinkingUi($('#cfg-baseurl')?.value || '', parsed);
  });
}

export { bindThinkingFields };
