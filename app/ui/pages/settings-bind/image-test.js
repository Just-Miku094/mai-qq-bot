'use strict';

function bindImageGenerationTest({ api, $, state }) {
  // 图片生成：Key 提示（写清"不同域不复用模型 Key"这条守卫）+「显示」+「试画一张」
  {
    const keyHint = $('#cfg-img-key-hint');
    if (keyHint) {
      const g = state.config?.imageGen || {};
      const host = (u) => { try { return new URL(String(u || '')).host.toLowerCase(); } catch { return ''; } };
      const aHost = host(g.baseUrl || state.config?.api?.baseUrl);
      const bHost = host(state.config?.api?.baseUrl);
      const sameHost = Boolean(aHost && bHost && aHost === bHost);
      const hasOwnKey = Boolean(g.hasApiKey);
      // 存过的 Key 记着"是给哪家的地址存的"（imageGen.apiKeyHost）：换地址后它不再被使用，
      // 这里如实说明"要重填"，别让用户以为留空就还是它在生效（2026-10-01 审查 P1）。
      keyHint.textContent = g.keyStale === true
        ? `存过的 Key 是给 ${g.keyHost || '另一个地址'} 的，当前地址要重新填一次才生效（不会把旧 Key 发给新地址）。`
        : hasOwnKey
        ? '已存过 Key（留空 = 保持不变）。'
        : (sameHost
          ? '地址与聊天模型同域：留空就会复用模型那把 Key。想用别的账号或别的网关就单独填一把。'
          : '地址与聊天模型不同域：必须单独填 Key —— 不会把模型那把 Key 发到这里（防串用）。');
    }
    const imgTestBtn = $('#img-test-btn');
    if (imgTestBtn) imgTestBtn.addEventListener('click', async () => {
      const out = $('#img-test-result');
      if (out) out.textContent = '画图要十几秒到一分钟，稍等…';
      imgTestBtn.disabled = true;
      try {
        const r = await api('/api/imagegen/test', { method: 'POST', body: JSON.stringify({}) });
        if (r.ok && r.image) {
          if (out) out.innerHTML = `画好了（${Math.round((r.bytes || 0) / 1024)} KB，按张计费）<br><img src="${r.image}" alt="试画结果" class="voice-preview" />`;
        } else if (out) {
          out.textContent = r.error || '画图失败';
        }
      } catch (e) { if (out) out.textContent = `失败：${e.message}`; }
      finally { imgTestBtn.disabled = false; }
    });
    // 「显示」按钮已并入统一的 keyToggles 表（下面），这里不再单独绑定 ——
    // 两处都监听同一个按钮会点一次触发两次，且只有那张表能正确处理「隐藏」。
  }
}

export { bindImageGenerationTest };
