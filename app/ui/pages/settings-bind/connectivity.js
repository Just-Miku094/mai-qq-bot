'use strict';

function bindProviderRequests({ api, enteredCredential, $, openModelAddModal, setProviderHint }) {
  // 连通性测试：抽成公共逻辑，两个入口共用
  // （健康卡片的 test-api-btn 与模型区块的 test-provider-btn 做的是同一件事）
  async function runConnectivityTest(btn, out, idleLabel) {
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = '测试中…';
    if (out) out.textContent = '';
    try {
      const baseUrl = $('#cfg-baseurl')?.value.trim() || '';
      const model = $('#cfg-model')?.value.trim() || '';
      // 只把"用户新输入的明文 Key"传给服务端；若是掩码/空则不传，
      // 让服务端用自己保存的 Key —— 不依赖明文读取端点，未设 token 时也能测试。
      const apiKey = enteredCredential('#cfg-apikey');
      const r = await api('/api/providers/test-chat', {
        method: 'POST',
        body: JSON.stringify({ baseUrl, apiKey, model })
      });
      const res = r.result || {};
      if (out) out.textContent = res.ok
        ? `✓ 测试通过（${res.latencyMs}ms）：${res.note || '请求成功'}`
        : `✗ 测试失败：${res.note || '未知错误'}`;
    } catch (e) {
      if (out) out.textContent = `测试失败：${e.message}`;
    }
    btn.disabled = false;
    btn.textContent = idleLabel;
  }

  const testProviderBtn = $('#test-provider-btn');
  if (testProviderBtn) testProviderBtn.addEventListener('click', () => runConnectivityTest(testProviderBtn, $('#provider-test-result'), '测试连通性'));

  // 当前 Base URL 右侧的“获取列表”
  const fetchCurrentBtn = $('#fetch-current-models-btn');
  if (fetchCurrentBtn) fetchCurrentBtn.addEventListener('click', async () => {
    const btn = fetchCurrentBtn;
    const base = $('#cfg-baseurl')?.value.trim() || '';
    if (!base) { setProviderHint('当前 Base URL 为空'); return; }
    btn.textContent = '拉取中…';
    try {
      const key = enteredCredential('#cfg-apikey');
      const r = await api('/api/providers/fetch-models', {
        method: 'POST',
        body: JSON.stringify({ baseUrl: base, apiKey: key })
      });
      const models = r.models || [];
      setProviderHint(models.length
        ? `已拉取 ${models.length} 个模型：在弹窗里勾选加入；清单里没有的可在下面「模型 id」手填。`
        : '该地址返回了空列表：请在下面「模型 id」里手动填模型名（例：见服务预设下方的说明）。');
      openModelAddModal(base, key, models);
      btn.textContent = '获取列表';
    } catch (e) {
      btn.textContent = '获取列表';
      const msg = String(e?.message ?? e);
      // 把"为什么拉不到"说清楚：401/403 基本都是 Key 不对（换服务后旧 Key 不会沿用）；
      // 404/无列表则是该服务不提供清单，让用户去手填，而不是以为功能坏了。
      const isAuth = /HTTP 40[13]|令牌|invalid|unauthorized|authentication|API key/i.test(msg);
      const isNoList = /HTTP 404|not found|no models|not support/i.test(msg);
      setProviderHint(isAuth
        ? `拉取失败：${msg} —— 多半是 Key 不对：换服务后请填这家的 API Key（旧 Key 不会自动沿用），或确认这家是否给这个地址发了 Key。`
        : isNoList
          ? `拉取失败：${msg} —— 该服务可能不提供模型列表，请在下面「模型 id」里手动填（例：见服务预设下方的说明）。`
          : `拉取失败：${msg}`);
    }
  });
}

export { bindProviderRequests };
