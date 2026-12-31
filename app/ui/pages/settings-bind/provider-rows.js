'use strict';

function bindProviderModelRows({ api, $, esc, state, setProviderHint }) {
  // 模型列表行：ID + 显示名
  let modelRows = [{ id: '', name: '' }];
  function renderModelRows() {
    const box = $('#model-rows');
    if (!box) return;
    box.innerHTML = `
      <table class="model-rows-table">
        <tr><th class="model-share-column">模型 ID</th><th class="model-share-column">模型目录显示名</th><th></th></tr>
        ${modelRows.map((row, i) => `
          <tr>
            <td><input type="text" class="mr-id" data-i="${i}" placeholder="如 glm-5.3-flash" value="${esc(row.id)}" /></td>
            <td><input type="text" class="mr-name" data-i="${i}" placeholder="如 智谱 GLM 5.3 Flash" value="${esc(row.name)}" /></td>
            <td class="model-share-value"><button class="btn btn-small btn-danger mr-del" data-i="${i}" ${modelRows.length <= 1 ? 'disabled' : ''}>删除</button></td>
          </tr>`).join('')}
      </table>`;
    box.querySelectorAll('.mr-id').forEach((el) => {
      el.addEventListener('input', () => { modelRows[Number(el.dataset.i)].id = el.value; });
    });
    box.querySelectorAll('.mr-name').forEach((el) => {
      el.addEventListener('input', () => { modelRows[Number(el.dataset.i)].name = el.value; });
    });
    box.querySelectorAll('.mr-del').forEach((el) => {
      el.addEventListener('click', () => {
        if (modelRows.length <= 1) return;
        modelRows.splice(Number(el.dataset.i), 1);
        renderModelRows();
      });
    });
  }
  renderModelRows();
  const addModelRowBtn = $('#add-model-row-btn');
  if (addModelRowBtn) addModelRowBtn.addEventListener('click', () => {
    modelRows.push({ id: '', name: '' });
    renderModelRows();
  });

  const confirmAddProviderBtn = $('#confirm-add-provider-btn');
  if (!confirmAddProviderBtn) return;
  confirmAddProviderBtn.providerGuard = 1;
  confirmAddProviderBtn.addEventListener('click', async () => {
    const owner = $('#cfg-apikey')?.providerOwner;
    if (!owner) { setProviderHint('页面版本已变化，请保留草稿，刷新后再操作。'); return; }
    const task = owner.begin(confirmAddProviderBtn);
    if (!task) return;
    try {
      const { baseUrl, apiKey } = task.body;
      const models = modelRows.map(r => ({ id: r.id.trim(), name: (r.name || r.id).trim() })).filter(m => m.id);
      const providers = (state.providers || []).filter(x => owner.clean(x.baseURL) === owner.clean(baseUrl));
      if (!apiKey && (providers.length !== 1 || !providers[0].hasKey)) {
        setProviderHint('请填写 API Key（新服务必须带密钥）'); return;
      }
      if (!models.length) { setProviderHint('请至少添加一个模型（先点「获取列表」勾选，或手动填一行）'); return; }
      const preset = $('#new-service-preset')?.value || '';
      const r = await api('/api/providers', {
        configSnapshot: task.configSnapshot,
        method: 'POST', body: JSON.stringify({ ...task.body, models, preset })
      });
      if (!task.current()) return;
      // 本操作只提交服务和模型，不能清空本页其他草稿或在延迟回调里重新加载整页。
      setProviderHint((r.created ? '已添加并切换为当前服务。' : '已保存服务和模型。') + '请保留其他草稿，刷新后查看最新配置。');
    } catch (e) {
      if (task.current()) setProviderHint(e.status === 409 ? owner.refresh : '添加失败，请核对服务地址、模型和 API Key。');
    } finally {
      task.finish();
    }
  });
}

export { bindProviderModelRows };
