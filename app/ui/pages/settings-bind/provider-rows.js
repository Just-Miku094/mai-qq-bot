'use strict';

function bindProviderModelRows({ loadSettings, api, enteredCredential, $, esc, state, setProviderHint }) {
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
  if (confirmAddProviderBtn) confirmAddProviderBtn.addEventListener('click', async () => {
    const norm = (u) => String(u || '').trim().replace(/[/]+$/, '');
    const baseUrl = $('#cfg-baseurl').value.trim();
    const rawKey = enteredCredential('#cfg-apikey');
    const models = modelRows.map((r) => ({ id: r.id.trim(), name: (r.name || r.id).trim() })).filter((m) => m.id);
    const pid = $('#cfg-provider')?.value || '';
    // 先按选中项找；没有选中项（直接填地址的部署）就按地址匹配已有提供商——
    // 否则这类部署"给当前服务补个模型"会被误要求填 Key（2026-09-27 实测）。
    const cur = (state.providers || []).find((x) => x.id === pid)
      || (state.providers || []).find((x) => norm(x.baseURL) === norm(baseUrl));
    // 空/掩码 = 沿用已保存的 Key（合并块里预填的就是它）；只有填了新明文才覆盖。
    const keyKept = !rawKey || rawKey === '******';
    if (!baseUrl) { setProviderHint('请填写 Base URL'); return; }
    if (keyKept && !(cur && norm(cur.baseURL) === norm(baseUrl) && cur.hasKey)) {
      setProviderHint('请填写 API Key（新服务必须带密钥）'); return;
    }
    if (!models.length) { setProviderHint('请至少添加一个模型（先点「获取列表」勾选，或手动填一行）'); return; }
    try {
      const preset = document.querySelector('#new-service-preset')?.value || '';
      const apiKey = keyKept ? '' : rawKey;
      const r = await api('/api/providers', { method: 'POST', body: JSON.stringify({ baseUrl, apiKey, models, preset }) });
      setProviderHint(r.created ? '已添加并切换为当前服务。' : '已保存（同地址合并模型，Key 未改动）。');
      modelRows = [{ id: '', name: '' }];
      renderModelRows();
      setTimeout(() => loadSettings(), 500);
    } catch (e) {
      setProviderHint(`添加失败：${e.message}`);
    }
  });
}

export { bindProviderModelRows };
