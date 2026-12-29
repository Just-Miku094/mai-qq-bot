'use strict';

function bindThinkingProbe({ api, enteredCredential, $, hostOfUrl, state, syncThinkingUi }) {
  const probeThinkingBtn = $('#probe-thinking-btn');
  if (probeThinkingBtn) probeThinkingBtn.addEventListener('click', async () => {
    const out = $('#probe-thinking-result');
    const show = (text) => {
      state.lastProbeNote = text;   // 落到 state：设置页重渲染后结果还在，不再闪一下就没
      if (out) { out.textContent = text; out.hidden = false; }
    };
    if (out) { out.textContent = '探测中…（发一条最小请求）'; out.hidden = false; }
    // 快照：探测要几秒钟，响应回来时输入框可能已被改掉——合并与刷新一律用点击时的值
    //（否则"已实测"会标到没测过的地址上，审查 2026-09-28）。
    const urlNow = String(document.querySelector('#cfg-baseurl')?.value || '').trim();
    const pid = String(state.config?.api?.provider || '');
    const prov = (state.providers || []).find((x) => x && x.id === pid) || null;
    const sameProviderHost = !!(prov && hostOfUrl(prov.baseURL || '') === hostOfUrl(urlNow));
    const rawKeyNow = enteredCredential('#cfg-apikey');
    const keyKept = !rawKeyNow || rawKeyNow === '******';
    // 与后端 storedKeyAllowedFor 同口径（整条 URL 归一化，不只比主机）——否则同主机不同路径
    // 的地址后端不会发已存 Key、前端却不给指引，用户只看到裸 401（复审 2026-09-28）。
    const normUrl = (v) => String(v || '').trim().replace(/\/+$/, '').toLowerCase();
    const knownUrls = [state.config?.api?.baseUrl, ...(state.providers || []).map((p) => p?.baseURL)]
      .map(normUrl).filter(Boolean);
    const knownHost = knownUrls.includes(normUrl(urlNow));
    probeThinkingBtn.disabled = true;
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
        if (raw) extraNow = JSON.parse(raw);
      } catch { /* 输入框 JSON 非法：忽略，探测按已保存值走 */ }
      const r = await api('/api/providers/probe-thinking', {
        method: 'POST',
        body: JSON.stringify({
          // providerId 只在"实测地址就是该 provider 存的地址"时带上：否则结论会记到
          // 没被实测的 provider 名下（审查 2026-09-28）。
          providerId: sameProviderHost ? pid : '',
          model: state.config?.api?.model || '',
          thinking: thinkingNow,
          extraBody: extraNow,
          baseUrl: urlNow,
          apiKey: keyKept ? '' : rawKeyNow
        })
      });
      const res = r?.result || {};
      // 不整页 loadSettings()：那会把刚填、还没保存的地址/Key/档位抹掉（实测反馈）。
      // 只把探测结论并入本地状态，再就地刷新思考区（提示/摘要/档位条）。
      if (state.config?.api) {
        state.config.api.thinkingProbe = {
          checkedAt: Date.now(),
          ok: res.ok === true,
          canDisable: (res.canDisable === undefined ? null : res.canDisable),
          reasoningTokens: Number(res.reasoningTokens) || 0,
          note: String(res.note || '').slice(0, 300),
          baseUrl: urlNow
        };
      }
      syncThinkingUi(urlNow);
      const suffix = (keyKept && !knownHost && res.ok === false)
        ? '（提示：未保存的地址不会使用已保存的 Key；该服务需要鉴权时，先在上方填这家的 Key 再测。）'
        : '';
      show(`${res.note || '完成'}${suffix}`);
    } catch (e) {
      show(`失败：${e.message}`);
    } finally {
      probeThinkingBtn.disabled = false;
    }
  });
}

export { bindThinkingProbe };
