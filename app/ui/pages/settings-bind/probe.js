'use strict';

function bindThinkingProbe({ api, $, state, syncThinkingUi }) {
  const probeThinkingBtn = $('#probe-thinking-btn');
  if (!probeThinkingBtn) return;
  probeThinkingBtn.providerGuard = 1;
  probeThinkingBtn.addEventListener('click', async () => {
    const out = $('#probe-thinking-result');
    const show = (text, persist = false) => {
      state.lastProbeNote = persist ? text : '';
      if (out) { out.textContent = text; out.hidden = false; }
    };
    const owner = $('#cfg-apikey')?.providerOwner;
    if (!owner) { show('页面版本已变化，请保留草稿，刷新后再操作。'); return; }
    const task = owner.begin(probeThinkingBtn);
    if (!task) return;
    show('探测中…（发一条最小请求）');
    const { baseUrl: urlNow, apiKey } = task.body;
    const known = [state.config?.api?.baseUrl, ...(state.providers || []).map(p => p?.baseURL)]
      .some(url => owner.clean(url) === owner.clean(urlNow));
    const current = owner.savedTarget();
    try {
      // 用"你此刻选中的档位"实测（不用先保存）：分设模式发四行现值对象（后端按 chat 档实测），
      // 统一条发单值；勾了跟随默认按配置走；额外参数也按输入框现值（解析失败则退回已保存值）。
      let thinkingNow;
      if (document.querySelector('#cfg-thinking-default')?.checked) {
        thinkingNow = 'on';
      } else if (document.querySelector('#cfg-thinking-split')?.checked) {
        const segVal = (id) => document.querySelector(`#${id} .seg-item.selected`)?.dataset.v || '';
        thinkingNow = {};
        for (const key of ['chat', 'judge', 'write', 'default']) thinkingNow[key] = segVal(`thinking-seg-${key}`) || 'on';
      } else {
        thinkingNow = document.querySelector('#thinking-seg .seg-item.selected')?.dataset.v || undefined;
      }
      let extraNow;
      try {
        const raw = String(document.querySelector('#cfg-extra-body')?.value || '').trim();
        if (current && raw) extraNow = JSON.parse(raw);
      } catch { /* 输入框 JSON 非法：忽略，探测按已保存值走 */ }
      const r = await api('/api/providers/probe-thinking', {
        configSnapshot: task.configSnapshot,
        method: 'POST',
        body: JSON.stringify({
          // providerId 只在"实测地址就是该 provider 存的地址"时带上：否则结论会记到
          // 没被实测的 provider 名下（审查 2026-09-28）。
          providerId: current ? state.config?.api?.provider : '',
          model: state.config?.api?.model || '',
          thinking: thinkingNow,
          extraBody: extraNow,
          ...task.body
        })
      });
      if (!task.current()) return;
      const res = r?.result || {};
      // 不整页 loadSettings()：那会把刚填、还没保存的地址/Key/档位抹掉（实测反馈）。
      // 只把探测结论并入本地状态，再就地刷新思考区（提示/摘要/档位条）。
      const persisted = !apiKey && current && owner.savedTarget() && r.persisted !== false && res.persisted !== false;
      if (persisted && state.config?.api) {
        task.acceptProbe?.(r);
        state.config.api.thinkingProbe = {
          checkedAt: Date.now(),
          ok: res.ok === true,
          canDisable: (res.canDisable === undefined ? null : res.canDisable),
          reasoningTokens: Number(res.reasoningTokens) || 0,
          note: String(res.note || '').slice(0, 300),
          baseUrl: urlNow
        };
      }
      if (persisted && !state.settingsDirty) syncThinkingUi(urlNow);
      const suffix = (!apiKey && !known && res.ok === false)
        ? '（提示：未保存的地址不会使用已保存的 Key；该服务需要鉴权时，先在上方填这家的 Key 再测。）'
        : '';
      show(`${res.note || '完成'}${suffix}`, persisted);
    } catch (e) {
      if (task.current()) show(e.status === 409 ? owner.refresh : '探测失败，请检查服务地址、模型和 API Key。');
    } finally {
      task.finish();
    }
  });
}

export { bindThinkingProbe };
