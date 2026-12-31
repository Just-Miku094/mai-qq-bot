'use strict';

function bindProviderRequests({ api, $, openModelAddModal, setProviderHint }) {
  function bind(selector, label, action) {
    const btn = $(selector);
    if (!btn) return;
    btn.providerGuard = 1;
    btn.addEventListener('click', async () => {
      const owner = $('#cfg-apikey')?.providerOwner;
      if (!owner) { setProviderHint('页面版本已变化，请保留草稿，刷新后再操作。'); return; }
      const task = owner.begin(btn);
      if (!task) return;
      btn.textContent = label;
      try {
        await action(owner, task);
      } catch (e) {
        if (!task.current()) return;
        if (e.status === 409) { setProviderHint(owner.refresh); return; }
        if (selector === '#test-provider-btn') {
          const out = $('#provider-test-result');
          if (out) out.textContent = '测试失败，请检查服务地址、模型和 API Key。';
        } else {
          setProviderHint('拉取失败，请检查服务地址和 API Key。不支持模型列表时，可在下方手动填写模型 ID。');
        }
      } finally {
        task.finish();
      }
    });
  }

  bind('#test-provider-btn', '测试中…', async (_owner, task) => {
    const out = $('#provider-test-result');
    if (out) out.textContent = '';
    const model = $('#cfg-model')?.value.trim() || '';
    const r = await api('/api/providers/test-chat', {
      configSnapshot: task.configSnapshot,
      method: 'POST', body: JSON.stringify({ ...task.body, model })
    });
    if (!task.current() || !out) return;
    const res = r.result || {};
    out.textContent = res.ok
      ? '✓ 测试通过（' + res.latencyMs + 'ms）：' + (res.note || '请求成功')
      : '✗ 测试失败：' + (res.note || '未知错误');
  });

  bind('#fetch-current-models-btn', '拉取中…', async (owner, task) => {
    const r = await api('/api/providers/fetch-models', {
      configSnapshot: task.configSnapshot,
      method: 'POST', body: JSON.stringify(task.body)
    });
    if (!task.current()) return;
    const models = r.models || [];
    setProviderHint(models.length
      ? '已拉取 ' + models.length + ' 个模型：在弹窗里勾选加入，清单里没有的可在下面「模型 id」手填。'
      : '该地址返回了空列表：请在下面「模型 id」里手动填模型名。');
    // 仅向当前弹窗交接这次查询的核验函数。旧版弹窗拿不到密钥，也不允许提交。
    owner.issue(models, task.current);
    openModelAddModal(task.body.baseUrl, '', models);
    const apply = $('#ma-apply');
    if (apply && apply.providerGuard !== 1) {
      apply.disabled = true;
      apply.textContent = '请刷新页面';
      setProviderHint(owner.refresh);
    }
  });
}

export { bindProviderRequests };
