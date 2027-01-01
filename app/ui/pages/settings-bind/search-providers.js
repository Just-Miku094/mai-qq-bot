'use strict';

function bindSearchProviderForm({ state, renderSettings, syncSettingsSaveBar, api, askForConfirmation, bindPeekToggle, $, bindSearchTest }) {
  const searchProviderSel = $('#cfg-searchprovider');
  if (!searchProviderSel) return;
  searchProviderSel.addEventListener('change', () => {
    const v = searchProviderSel.value;
    const fields = {
      bing: '#bing-search-fields',
      deepseek: '#deepseek-search-fields',
      zhipu: '#zhipu-search-fields',
      bocha: '#bocha-search-fields',
      baidu: '#baidu-search-fields',
      metaso: '#metaso-search-fields',
      doubao: '#doubao-search-fields',
      tavily: '#tavily-search-fields',
      aggregate: '#aggregate-search-fields'
    };
    for (const [provider, sel] of Object.entries(fields)) {
      const el = $(sel);
      // 自定义项形如 'custom:<id>'，统一按 custom 前缀匹配
      if (el) el.hidden = provider !== v;
    }
    const manage = $('#custom-provider-manage');
    if (manage) manage.hidden = !(v.startsWith('custom:'));
  });

  const epoch = state?.settingsFormEpoch;
  const stale = '配置或页面已变化，请保留草稿并刷新核对。';
  const uncertain = '未能确认保存结果，请保留草稿并刷新核对，切勿重复提交。';
  const addHint = $('#add-search-provider-hint');
  const actionHint = $('#search-provider-action-hint');
  const input = id => $('#new-sp-' + id)?.value?.trim() || '';
  const target = () => JSON.stringify([input('type'), input('baseurl')]);
  const draft = () => ({
    name: input('name'), type: input('type') || 'openai', baseUrl: input('baseurl'),
    apiKey: input('apikey'), model: input('model')
  });
  let busy = false;
  let otherEdit;
  let testSerial = 0;
  let keyTarget;
  bindPeekToggle('new-sp-apikey-peek', 'new-sp-apikey');

  // 只监听当次挂载的控件，外层表单本身会被反复复用。普通保存后可从新快照继续操作。
  function edit({ target: node }) {
    if (node.id === 'new-sp-apikey') keyTarget = target();
    if (node.id === 'new-sp-baseurl' || node.id === 'new-sp-type') {
      if (input('apikey') && keyTarget !== target()) keyTarget = null;
    }
    if (!node.id.startsWith('new-sp-') && !node.id.startsWith('cfg-search-test-')
      && node !== searchProviderSel) otherEdit = state?.credentialForm;
    if (actionHint?.textContent === '测试中…') actionHint.textContent = '';
    const result = $('#cfg-search-test-result');
    if (result?.textContent === '搜索中…') result.textContent = '输入已变化，请重新测试。';
    if (busy) {
      const message = '草稿已变化，请保留输入并核对操作结果。';
      if (addHint) addHint.textContent = message;
      if (actionHint) actionHint.textContent = message;
    }
  }
  for (const node of $('#settings-form')?.querySelectorAll?.('input, select, textarea') || []) {
    node.addEventListener('input', edit);
    node.addEventListener('change', edit);
  }

  function own(hint, writing = false) {
    const form = state?.credentialForm;
    const config = form?.config;
    const live = () => state?.tab === 'settings' && state.settingsSection === 'search'
      && state.settingsFormEpoch === epoch && $('#cfg-searchprovider') === searchProviderSel
      && form && form === state.credentialForm && form.epoch === epoch && form.section === 'search'
      && config === state.config && api.deviceReady?.(config, 'search') === true
      && form.revision && form.revision === api.configRevision?.(config);
    if (!live() || !state.settingsScope) { hint.textContent = stale; return; }
    if (busy || state.settingsSaving?.()) return;
    if (writing && form === otherEdit && state.settingsDirty) {
      hint.textContent = '请先保存或放弃其他搜索设置的改动。';
      return;
    }
    if (writing) state.settingsSaveEpoch++;
    const owner = state.settingsScope();
    const provider = searchProviderSel.value;
    const fields = draft();
    const baseline = JSON.stringify([fields, config.webSearch]);
    const current = () => live() && owner.current() && provider === searchProviderSel.value
      && JSON.stringify([draft(), config.webSearch]) === baseline;
    return { config, provider, fields, current };
  }

  // 注册旧版本测试函数会无版本地发请求，混用时只显示刷新提示。
  if (bindSearchTest?.ownsSearch) bindSearchTest(own);
  else {
    const box = $('#cfg-search-test-result');
    if (box) box.textContent = stale;
  }

  function listed(config, provider) {
    if (typeof provider !== 'string' || !provider.startsWith('custom:')) return;
    const id = provider.slice('custom:'.length);
    const rows = config.webSearch?.providers?.filter(p => p.id === id);
    return id && rows?.length === 1 ? rows[0] : null;
  }

  // 票据只用来证明快照有效。确认已保存需同时验证操作回执和独立读回的脱敏内容。
  function verified(owner, receipt, fresh, remove) {
    if (receipt?.ok !== true || api.deviceReady?.(fresh, 'search') !== true) return false;
    const ws = fresh.webSearch;
    const rows = ws?.providers;
    if (!Array.isArray(rows) || rows.some(row => !row?.id || Object.hasOwn(row, 'apiKey'))
      || receipt.selected !== ws.provider) return false;
    const saved = owner.config.webSearch || {};
    const id = remove ? owner.provider.slice('custom:'.length) : receipt.provider?.id;
    const others = list => list.filter(p => p.id !== id).map(p =>
      [p.id, p.name, p.type, p.baseUrl, p.model, p.count, p.timeoutMs, p.hasApiKey]);
    if (!id || JSON.stringify(others(saved.providers || [])) !== JSON.stringify(others(rows))) return false;
    if (remove) {
      return receipt.deletedId === id && !rows.some(p => p.id === id)
        && ws.provider === (saved.provider === owner.provider ? 'bing' : saved.provider || 'bing');
    }
    const item = receipt.provider;
    const found = listed(fresh, ws.provider);
    const fields = owner.fields;
    const previous = saved.providers?.find(p => p.baseUrl === fields.baseUrl
      && (p.type || 'openai').toLowerCase() === fields.type);
    return item?.id && found && !Object.hasOwn(item, 'apiKey')
      && (previous ? item.id === previous.id : !saved.providers?.some(p => p.id === item.id))
      && found.id === item.id
      && item.baseUrl === fields.baseUrl && item.type === fields.type && item.model === fields.model
      && item.name === (fields.name || previous?.name || fields.baseUrl)
      && item.hasApiKey === Boolean((fields.apiKey && fields.apiKey !== '******') || previous?.hasApiKey)
      && ['name', 'baseUrl', 'type', 'model', 'hasApiKey'].every(k => found[k] === item[k]);
  }

  async function change(remove) {
    const hint = remove ? actionHint : addHint;
    const owner = own(hint, true);
    if (!owner) return;
    const { config, provider, fields, current } = owner;
    const item = listed(config, provider);
    if (remove) {
      if (!item) { hint.textContent = stale; return; }
      if (fields.baseUrl || fields.name || fields.apiKey || fields.model) {
        hint.textContent = '请先处理正在填写的新服务。';
        return;
      }
    } else {
      if (!fields.baseUrl) { hint.textContent = '请先填接口地址'; return; }
      if (fields.apiKey && keyTarget !== target()) {
        hint.textContent = '请核对接口地址和类型，重新输入密钥或清空密钥。';
        return;
      }
    }
    busy = true;
    state.settingsSaving = current;
    try {
      if (remove && !await askForConfirmation(`确定删除搜索服务「${item.name || item.baseUrl}」？`)) return;
      if (!current()) return;
      hint.textContent = remove ? '删除中…' : '添加中…';
      let receipt;
      try {
        receipt = await api('/api/search-providers', {
          configSnapshot: config, method: remove ? 'DELETE' : 'POST',
          body: JSON.stringify(remove ? { id: item.id } : { ...fields, select: true })
        });
      } catch (error) {
        if (!current()) return;
        if (error.status === 409) { hint.textContent = stale; return; }
        if (error.status === 400) { hint.textContent = '请核对搜索服务、接口地址和密钥归属。'; return; }
        // 请求可能已经提交。仅重读，不重发，不用旧表单覆写。
      }
      if (!current()) return;
      const signed = api.deviceReady?.(receipt, 'search');
      const fresh = await api('/api/config', { cache: 'no-store', ...(signed ? { configSnapshot: receipt } : {}) });
      if (!current()) return;
      if (!signed || !verified(owner, receipt, fresh, remove)) { hint.textContent = uncertain; return; }
      const query = $('#cfg-search-test-query')?.value;
      const meme = $('#cfg-search-test-meme')?.checked;
      state.config = fresh;
      state.settingsDirty = false;
      renderSettings();
      syncSettingsSaveBar();
      if (query) $('#cfg-search-test-query').value = query;
      if (meme !== undefined) $('#cfg-search-test-meme').checked = meme;
      const result = $('#cfg-save-result');
      if (result) result.textContent = result.title = remove ? '已删除搜索服务 ✓' : '已添加并选中 ✓';
    } catch {
      if (current()) hint.textContent = uncertain;
    } finally {
      if (state.settingsSaving === current) state.settingsSaving = null;
      busy = false;
    }
  }
  $('#add-search-provider-btn')?.addEventListener('click', () => change(false));
  $('#del-search-provider-btn')?.addEventListener('click', () => change(true));

  $('#test-search-provider-btn')?.addEventListener('click', async () => {
    const owner = own(actionHint);
    if (!owner) return;
    if (!listed(owner.config, owner.provider)) { actionHint.textContent = stale; return; }
    const serial = ++testSerial;
    const current = () => serial === testSerial && owner.current();
    actionHint.textContent = '测试中…';
    try {
      const r = await api('/api/search-providers/test', {
        method: 'POST', configSnapshot: owner.config, body: JSON.stringify({ providerId: owner.provider })
      });
      if (!current()) return;
      const res = r.result || {};
      actionHint.textContent = res.ok
        ? `✓ 可用（${res.count} 条结果，${res.latencyMs}ms）${res.sample ? `：${res.sample.slice(0, 30)}` : ''}`
        : `✗ ${res.note || '不可用'}`;
    } catch (error) {
      if (current()) actionHint.textContent = error.status === 409 ? stale : '测试失败，请核对服务设置。';
    }
  });
}

export { bindSearchProviderForm };
