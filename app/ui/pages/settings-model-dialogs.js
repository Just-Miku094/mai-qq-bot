// 模型切换、勾选和删除。每个弹窗保有独立的选择集与事件回调。
import { api, configRevision } from '../core/api.js';
import { $, esc } from '../core/dom.js';

// 同一次挂载、同一本目录和同一份签名配置才能认领操作。
// 选择与删除会重载设置，不能覆盖草稿。添加只消费勾选项并保留页面草稿。
function modelDialogGuard(state, overlay, adding = false) {
  const modelDialogOwners = modelDialogGuard.owners ??= new WeakMap();
  const configSnapshot = state.config;
  const revision = configRevision(configSnapshot);
  const scope = state.settingsScope?.();
  const providers = state.providers;
  const page = $('#cfg-apikey')?.providerOwner;
  const entries = (providers || []).map(p => [p, p.id, p.baseURL, p.anthropicOrigin, JSON.stringify(p.models)]);
  const fields = ['#cfg-baseurl', '#cfg-provider', '#cfg-model', '#new-service-preset'].map(id => {
    const field = $(id);
    return [id, field, field?.value];
  });
  const marker = {};
  modelDialogOwners.set(state, marker);
  const dirty = () => state.settingsDirty || [state.modelReplacementDirty, state.modelReplacementTriggerDirty]
    .some(group => Object.values(group || {}).some(Boolean));
  const live = () => modelDialogOwners.get(state) === marker && overlay.isConnected
    && overlay.dataset.closing !== '1';
  const current = () => live() && scope?.current() && state.tab === 'settings' && state.settingsSection === 'api'
    && page === $('#cfg-apikey')?.providerOwner && page?.snapshot?.() === true
    && !state.providerCatalogUnavailable && providers === state.providers && entries.length === providers?.length
    && entries.every(([p, id, base, anthropic, models], i) => providers[i] === p && p.id === id
      && base === p.baseURL && anthropic === p.anthropicOrigin && models === JSON.stringify(p.models))
    && fields.every(([id, node, value]) => node === $(id) && value === node?.value)
    && revision && api.protection === 'scoped-v1' && configRevision.protection === 'scoped-v1'
    && configRevision(configSnapshot) === revision && (adding || !dirty())
    && !state.settingsSaving?.() && !state.graduationPosting?.() && $('#save-cfg-btn')?.getAttribute('aria-busy') !== 'true';
  function notice(text) {
    if (!live()) return;
    const slot = overlay.querySelector('[role="status"]');
    if (slot) slot.textContent = text;
  }

  let busy = false;
  async function run(row, send, onSuccess, confirm) {
    if (busy || !row.isConnected) return;
    if (!current()) {
      notice('请先处理草稿或刷新配置，再重新打开。');
      return;
    }
    busy = true;
    const model = row.dataset.model;
    const owns = () => current() && row.isConnected && row.dataset.model === model;
    try {
      if (confirm && !await confirm()) { busy = false; return; }
      if (!owns()) { busy = false; return; }
      const accepted = await send(configSnapshot);
      if (!owns()) return;
      if (!accepted) { notice('未收到有效回执，请刷新核对。'); return; }
      await onSuccess();
    } catch (error) {
      if (owns()) notice(error?.status === 409 ? '配置已变化，请刷新后核对。' : '无法确认操作结果，请刷新核对。');
    }
    // 写出后不重试，重新打开必须再确认。版本过期时由服务端拒绝。
  }
  return { current, configSnapshot, run };
}

function modelReceiptMatches(result, baseUrl, id) {
  const p = result?.provider;
  const clean = v => typeof v === 'string' ? v.trim().replace(/\/+$/, '') : '';
  return result?.ok === true && typeof p?.id === 'string' && !!p.id.trim() && (!id || p.id === id) && typeof p.baseURL === 'string'
    && clean(p.baseURL) === clean(baseUrl) && Array.isArray(p.models);
}

/** 选择模型：左提供商 / 右模型，点击模型后保存到当前 api 配置并关闭。 */
function showModelPicker({ state, closeModelModal, loadSettings, modelModalShell }) {
  const providers = state.providers || [];
  if (!providers.length) {
    $('#provider-hint').textContent = '还没有模型：请先在「模型 API」里选服务预设或填地址，再点「获取列表」添加。';
    return;
  }
  const overlay = modelModalShell({
    head: '选择模型',
    body: `
      <div class="model-modal-left" id="mm-left"></div>
      <div class="model-modal-right" id="mm-right"></div>`,
    foot: `<span role="status" class="hint"></span><button class="btn" id="mm-cancel">取消</button>`
  });
  const guard = modelDialogGuard(state, overlay);
  const left = overlay.querySelector('#mm-left');
  const right = overlay.querySelector('#mm-right');
  const current = state.config?.api?.provider;
  let activePid = current || providers[0].id;
  function renderLeft() {
    left.innerHTML = providers.map((p) =>
      `<div class="mm-prov ${p.id === activePid ? 'active' : ''}" data-pid="${esc(p.id)}">${esc(p.displayName || p.id)}</div>`).join('');
    left.querySelectorAll('.mm-prov').forEach((el) => {
      el.addEventListener('click', () => { activePid = el.dataset.pid; renderLeft(); renderRight(); });
    });
  }
  function renderRight() {
    const p = providers.find((x) => x.id === activePid);
    if (!p) { right.innerHTML = ''; return; }
    const names = p.modelNames || {};
    right.innerHTML = p.models.map((m) => `
      <div class="mm-model" data-pid="${esc(p.id)}" data-model="${esc(m)}">
        <span class="mm-check">${m === state.config?.api?.model && p.id === current ? '✓' : ''}</span>
        <span>${esc(names[m] || m)}</span>
        <span class="muted u-xs">${esc(m)}</span>
      </div>`).join('') || '<div class="muted u-p-10">该提供商下没有模型</div>';
    right.querySelectorAll('.mm-model').forEach((el) => {
      const model = el.dataset.model;
      el.addEventListener('click', () => guard.run(el, async configSnapshot => {
        if (el.dataset.model !== model || el.dataset.pid !== p.id || !p.models.includes(model)) return false;
        const selection = { provider: p.id, model, baseUrl: p.baseURL, apiFormat: p.anthropicOrigin ? 'anthropic' : 'openai' };
        const result = await api('/api/config', {
          method: 'POST', configSnapshot, body: JSON.stringify({ api: selection })
        });
        return result?.ok === true && !!configRevision(result.config) && Object.entries(selection).every(([k, v]) => result.config?.api?.[k] === v);
      }, () => {
        closeModelModal(overlay);
        return loadSettings();
      }));
    });
  }
  renderLeft();
  renderRight();
  overlay.querySelector('#mm-cancel').addEventListener('click', () => closeModelModal(overlay));
}

/** “获取列表”后的勾选添加弹窗：已添加的模型显示为已选（不可重复勾选）。 */
/**
 * “获取列表”后的勾选添加弹窗。
 *
 * 两个针对中转站的优化：
 *   1. 搜索框：中转站常返回几百上千个模型，没有搜索就没法用
 *   2. 双列模式：若模型 id 普遍带 "/"（OpenRouter 风格的 vendor/model），
 *      拆成左厂商 / 右模型两列，比一长条列表好找得多；否则保持单列 + 搜索
 */
function showModelAdd(baseUrl, _apiKey, remoteModels, { state, closeModelModal, modelModalShell }) {
  const owner = $('#cfg-apikey')?.providerOwner;
  const providers = state.providers || [];
  const matchesBase = providers.filter(p => owner?.clean(p.baseURL) === owner?.clean(baseUrl));
  const existingProvider = matchesBase[0];
  const existingIds = new Set(existingProvider?.models || []);
  const all = (remoteModels || []).slice();

  // 有多少比例的 id 是 vendor/model 形式？超过一半就启用双列
  const slashed = all.filter((m) => String(m).includes('/'));
  const dual = all.length > 0 && slashed.length / all.length >= 0.5;

  // 预先按厂商分组（仅双列模式用）
  const groups = new Map();
  for (const m of all) {
    const s = String(m);
    const vendor = dual ? (s.includes('/') ? s.slice(0, s.indexOf('/')) : '(其他)') : '';
    if (!groups.has(vendor)) groups.set(vendor, []);
    groups.get(vendor).push(s);
  }
  const vendorList = [...groups.keys()].sort((a, b) => {
    if (a === '(其他)') return 1;
    if (b === '(其他)') return -1;
    return groups.get(b).length - groups.get(a).length;
  });

  const countText = `共 ${all.length} 个模型${dual ? ` · ${vendorList.length} 个厂商` : ''}`;

  const overlay = modelModalShell({
    head: '勾选模型加入列表',
    body: `
      <div class="ma-toolbar">
        <input type="text" id="ma-search" placeholder="搜索模型或厂商…" autocomplete="off" />
        <span class="muted u-small-nowrap" id="ma-count">${esc(countText)}</span>
      </div>
      <div class="ma-body ${dual ? 'dual' : 'single'}">
        ${dual ? '<div class="model-modal-left" id="ma-left"></div>' : ''}
        <div class="model-modal-right" id="ma-right"></div>
      </div>`,
    foot: `<button class="btn" id="ma-cancel">取消</button>
           <button class="btn btn-primary" id="ma-apply">加入列表</button>`
  });

  const guard = modelDialogGuard(state, overlay, true);
  const searchEl = overlay.querySelector('#ma-search');
  const countEl = overlay.querySelector('#ma-count');
  const right = overlay.querySelector('#ma-right');
  const left = dual ? overlay.querySelector('#ma-left') : null;

  let activeVendor = dual ? vendorList[0] : '';
  let keyword = '';

  // 渲染成 checkbox 行
  const rowHtml = (m) => {
    const added = existingIds.has(m);
    const modelPart = dual && String(m).includes('/') ? String(m).slice(String(m).indexOf('/') + 1) : String(m);
    return `
      <label class="mm-model">
        <input type="checkbox" class="ma-check" value="${esc(m)}" ${added ? 'checked disabled' : ''} />
        <span class="mm-model-text">${esc(modelPart)}</span>
        ${added ? '<span class="muted u-xs">已添加</span>' : ''}
      </label>`;
  };

  function matches(m) {
    if (!keyword) return true;
    return String(m).toLowerCase().includes(keyword);
  }

  function renderRight() {
    const pool = dual ? (groups.get(activeVendor) || []) : all;
    const list = pool.filter(matches);
    right.innerHTML = list.length
      ? list.map(rowHtml).join('')
      : '<div class="muted u-p-10">没有匹配的模型</div>';
    // 更新计数：显示当前筛选出来的数量
    countEl.textContent = keyword
      ? `${list.length} / ${dual ? pool.length : all.length}`
      : countText;
  }

  function renderLeft() {
    if (!left) return;
    const vendors = vendorList.filter((v) => (groups.get(v) || []).some(matches));
    left.innerHTML = vendors.length
      ? vendors.map((v) => `
          <div class="mm-prov ${v === activeVendor ? 'active' : ''}" data-vendor="${esc(v)}">
            ${esc(v)} <span class="muted u-xs">${(groups.get(v) || []).filter(matches).length}</span>
          </div>`).join('')
      : '<div class="muted u-p-10">没有匹配的厂商</div>';
    left.querySelectorAll('.mm-prov').forEach((el) => {
      el.addEventListener('click', () => {
        activeVendor = el.dataset.vendor;
        renderLeft();
        renderRight();
      });
    });
    // 当前厂商被搜索过滤掉了 → 自动切到第一个可见的
    if (vendors.length && !vendors.includes(activeVendor)) {
      activeVendor = vendors[0];
      renderLeft();
      renderRight();
    }
  }

  // 搜索：输入时同时刷两列（双列模式下左列的计数也要跟着变）
  searchEl.addEventListener('input', () => {
    keyword = String(searchEl.value || '').trim().toLowerCase();
    renderLeft();
    renderRight();
  });

  renderLeft();
  renderRight();

  overlay.querySelector('#ma-cancel').addEventListener('click', () => closeModelModal(overlay));
  const apply = overlay.querySelector('#ma-apply');
  apply.providerGuard = 1;
  let submitted = false;
  const live = () => overlay.isConnected !== false && overlay.dataset.closing !== '1'
    && $('#ma-apply') === apply;
  apply.addEventListener('click', async () => {
    if (!live() || submitted) return;
    if (matchesBase.length > 1 || !guard.current() || !owner?.accepts(remoteModels)) {
      countEl.textContent = '设置已变化，请关闭弹窗后重新获取列表。';
      return;
    }
    const picked = [...overlay.querySelectorAll('.ma-check:checked')].map((el) => el.value);
    const newModels = picked.filter((m) => !existingIds.has(m));
    if (newModels.some(m => !all.includes(m))) {
      countEl.textContent = '列表已变化，请重新获取。';
      return;
    }
    if (!newModels.length) {
      closeModelModal(overlay);
      return;
    }
    const task = owner.begin(apply);
    if (!task) return;
    try {
      if (!existingProvider && !task.body.apiKey) {
        countEl.textContent = '新增服务需要密钥，请填写 API Key 后重新获取列表。';
        return;
      }
      const models = newModels.map(m => ({ id: m, name: m }));
      const body = existingProvider
        ? { providerId: existingProvider.id, baseUrl, models }
        : { ...task.body, models };
      const endpoint = existingProvider ? '/api/providers/models' : '/api/providers';
      submitted = true;
      const result = await api(endpoint, { method: 'POST', configSnapshot: guard.configSnapshot, body: JSON.stringify(body) });
      if (!guard.current() || !task.current() || !live()) return;
      if (!modelReceiptMatches(result, baseUrl, existingProvider?.id)
          || !newModels.every(m => result.provider.models.includes(m))) {
        countEl.textContent = '回执不完整，请保留草稿并刷新核对。';
        return;
      }
      closeModelModal(overlay);
      $('#provider-action-hint').textContent = '已加入 ' + newModels.length + ' 个模型。请保留其他草稿，刷新后查看最新配置。';
    } catch (e) {
      if (guard.current() && task.current() && live()) countEl.textContent = e?.status === 409 ? owner.refresh : '结果未确认，请保留草稿并刷新核对。';
    } finally {
      task.finish();
    }
  });
}

/** 删除模型：左提供商 / 右模型（带删除按钮），暗红色调。 */
function showModelDelete({ state, closeModelModal, loadSettings, modelModalShell, askForConfirmation }) {
  const providers = (state.providers || []).filter((p) => !p.managedByMagpie);
  if (!providers.length) {
    $('#provider-action-hint').textContent = '模型目录为空，没有可删除的模型。';
    return;
  }
  const overlay = modelModalShell({
    head: '删除模型',
    body: `
      <div class="model-modal-left" id="md-left"></div>
      <div class="model-modal-right" id="md-right"></div>`,
    foot: `<span role="status" class="hint"></span><button class="btn" id="md-cancel">关闭</button>`,
    danger: true
  });
  const guard = modelDialogGuard(state, overlay);
  const left = overlay.querySelector('#md-left');
  const right = overlay.querySelector('#md-right');
  let activePid = providers[0].id;
  function renderLeft() {
    left.innerHTML = providers.map((p) =>
      `<div class="mm-prov ${p.id === activePid ? 'active' : ''}" data-pid="${esc(p.id)}">${esc(p.displayName || p.id)}</div>`).join('');
    left.querySelectorAll('.mm-prov').forEach((el) => {
      el.addEventListener('click', () => { activePid = el.dataset.pid; renderLeft(); renderRight(); });
    });
  }
  function renderRight() {
    const p = providers.find((x) => x.id === activePid);
    if (!p) { right.innerHTML = ''; return; }
    const names = p.modelNames || {};
    right.innerHTML = p.models.map((m) => `
      <div class="mm-model" data-model="${esc(m)}">
        <span>${esc(names[m] || m)}</span>
        <span class="muted u-xs">${esc(m)}</span>
        <button class="mm-del">删除</button>
      </div>`).join('') || '<div class="muted u-p-10">该提供商下没有模型</div>';
    right.querySelectorAll('.mm-model').forEach((el) => {
      const model = el.dataset.model;
      el.querySelector('.mm-del').addEventListener('click', e => {
        e.stopPropagation();
        if (el.dataset.model !== model || !p.models.includes(model)) return;
        return guard.run(el, async configSnapshot => {
          const result = await api('/api/providers/models', {
            method: 'DELETE', configSnapshot,
            body: JSON.stringify({ providerId: p.id, baseUrl: p.baseURL, modelId: model })
          });
          return modelReceiptMatches(result, p.baseURL, p.id) && !result.provider.models.includes(model)
            && p.models.every(m => m === model || result.provider.models.includes(m));
        }, () => {
          closeModelModal(overlay);
          return loadSettings();
        }, () => askForConfirmation('确定从「' + (p.displayName || p.id) + '」删除模型 ' + model + '？'));
      });
    });
  }
  renderLeft();
  renderRight();
  overlay.querySelector('#md-cancel').addEventListener('click', () => closeModelModal(overlay));
}

export { showModelPicker, showModelAdd, showModelDelete };
