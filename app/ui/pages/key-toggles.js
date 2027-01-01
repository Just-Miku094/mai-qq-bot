// 已保存密钥的「显示 / 隐藏」：设置页里所有"填过就看不见"的 Key / 令牌共用一套。
//
// 为什么单独一个模块：/api/config 下发的配置里密钥字段是**删掉**的（按字段名命中
// src/core/secret-keys.js 的 SECRET_KEY_PATTERN），所以明文只能向各自的受守卫端点回读，
// 每加一处密钥就要接一条端点 + 一个开关。这套逻辑原来长在 ui/pages/settings-bind.js 里，
// 该文件已顶到 max-lines 上限（1800），所以拆到这里。
//
// 与"正在输入"的密码框（登录令牌、SnowLuma 改密、新增搜索服务的 Key）不同：
// 那些没有已保存的值，用 ui/core/dom-util.js 的 bindPeekToggle（纯本地切 type）。
import { api } from '../core/api.js';
import { ASR_SERVICES } from '../core/constants.js';
import { $ } from '../core/dom.js';
import { asrSlotOf, hostOfUrl } from '../core/format.js';
import { state } from '../core/state.js';

// 输入框 id -> 搜索服务字段名（/api/config 里的搜索 Key 是脱敏的，
// 所以「显示」必须向后端专用端点要明文，不能直接读 state.config）
const SEARCH_KEY_FIELDS = {
  'cfg-ds-searchkey': 'deepseek',
  'cfg-zhipu-key': 'zhipu',
  'cfg-bocha-key': 'bocha',
  'cfg-baidu-key': 'baidu',
  'cfg-metaso-key': 'metaso',
  'cfg-doubao-key': 'doubao',
  'cfg-tavily-key': 'tavily'
};

/**
 * 前端点「显示」时向后端要真实 Key。
 * 说明：这些端点都只放行本机控制台请求（服务端校验来源），本地单机使用不受影响。
 */
async function fetchRealKey(inputId, configSnapshot) {
  if (deviceCredential(inputId) && (!configSnapshot || configSnapshot !== state.credentialForm?.config
      || api.deviceReady?.(configSnapshot, 'keys') !== true)) throw new Error('请保留草稿并刷新后再试。');
  if (inputId === 'cfg-apikey') {
    const pid = state.config?.api?.provider;
    if (pid) {
      const r = await api(`/api/providers/key?providerId=${encodeURIComponent(pid)}`, { configSnapshot: state.config });
      return String(r.apiKey || '');
    }
    const r = await api('/api/api-key', { configSnapshot: state.config });
    return String(r.apiKey || '');
  }
  if (inputId === 'cfg-fallback-apikey') {
    const r = await api('/api/fallback-key', { configSnapshot: state.config });
    return String(r.apiKey || '');
  }
  if (inputId === 'cfg-asr-key' || inputId === 'cfg-asr-secretid' || inputId === 'cfg-asr-secretkey') {
    const field = { 'cfg-asr-key': 'apiKey', 'cfg-asr-secretid': 'secretId', 'cfg-asr-secretkey': 'secretKey' }[inputId];
    // 带上表单**当前选中**的槽位（与切换预设时的掩码同源）：刚切换、还没保存时，
    // 服务端按已保存配置解析会把上一家的明文显示在新服务名下（2026-10-02 全量审查）。
    const item = ASR_SERVICES.find((x) => x.id === String($('#cfg-asr-service')?.value || ''));
    const slot = item ? asrSlotOf(item.provider, $('#cfg-asr-baseurl')?.value || '') : '';
    const r = await api(`/api/asr-key?field=${encodeURIComponent(field)}${slot ? `&slot=${encodeURIComponent(slot)}` : ''}`, { configSnapshot: state.config });
    return String(r.apiKey || '');
  }
  if (inputId === 'cfg-obtoken' || inputId === 'cfg-obhttptoken') {
    const field = inputId === 'cfg-obtoken' ? 'ws' : 'http';
    const r = await api(`/api/onebot-key?field=${encodeURIComponent(field)}`, { configSnapshot });
    return String(r.token || '');
  }
  if (inputId === 'cfg-img-key') {
    // 同款：把表单里当前填的地址主机带上（空 = 跟随聊天模型，服务端按"当前这家"回显）
    const host = hostOfUrl($('#cfg-img-baseurl')?.value || '');
    const r = await api(`/api/imagegen/key${host ? `?host=${encodeURIComponent(host)}` : ''}`, { configSnapshot: state.config });
    return String(r.apiKey || '');
  }
  if (inputId === 'cfg-tts-key') {
    // 语音合成的 Key 按服务分家（火山/豆包/MiniMax 各一把），所以要把当前选中的那家带上
    const service = String($('#cfg-tts-service')?.value || '').trim();
    const r = await api(`/api/tts/key?service=${encodeURIComponent(service)}`, { configSnapshot: state.config });
    return String(r.apiKey || '');
  }
  const field = SEARCH_KEY_FIELDS[inputId];
  if (field) {
    const r = await api(`/api/search-key?field=${encodeURIComponent(field)}`, { configSnapshot });
    return String(r.apiKey || '');
  }
  return '';
}

/**
 * 把设置页里所有密钥输入框的「显示 / 隐藏」接上（幂等：同一个按钮只接一次）。
 *
 * hideTo：隐藏时输入框该回到什么值。默认 '******'（服务端把"掩码"当"保持不变"）；
 *   **OneBot 令牌例外**：这两个字段在表单中的"保持不变"是**空串**。
 * note：取不到明文时把原因写进这个提示元素（例如"这一家还没存过 Key"）。
 *   **不配也有提示位**：没配 note 的开关会在它所在的字段块里现挂一个 `.key-toggle-note`
 *   （见 resolveNoteEl）。原先只有 TTS 配了 note，其余 14 个取明文失败时点一下毫无反应 ——
 *   2026-10-01 第六轮审查。
 * 不读 input.type 判断当前状态（见下），也不在隐藏时再向端点要一次明文。
 */
const KEY_TOGGLES = [
  { btn: 'cfg-apikey-toggle', input: 'cfg-apikey' },
  { btn: 'cfg-fallback-apikey-toggle', input: 'cfg-fallback-apikey' },
  { btn: 'cfg-ds-searchkey-toggle', input: 'cfg-ds-searchkey' },
  { btn: 'cfg-zhipu-key-toggle', input: 'cfg-zhipu-key' },
  { btn: 'cfg-bocha-key-toggle', input: 'cfg-bocha-key' },
  { btn: 'cfg-baidu-key-toggle', input: 'cfg-baidu-key' },
  { btn: 'cfg-metaso-key-toggle', input: 'cfg-metaso-key' },
  { btn: 'cfg-doubao-key-toggle', input: 'cfg-doubao-key' },
  { btn: 'cfg-tavily-key-toggle', input: 'cfg-tavily-key' },
  { btn: 'cfg-asr-key-toggle', input: 'cfg-asr-key' },
  { btn: 'cfg-asr-secretid-toggle', input: 'cfg-asr-secretid' },
  { btn: 'cfg-asr-secretkey-toggle', input: 'cfg-asr-secretkey' },
  { btn: 'cfg-obtoken-toggle', input: 'cfg-obtoken', hideTo: '' },
  { btn: 'cfg-obhttptoken-toggle', input: 'cfg-obhttptoken', hideTo: '' },
  { btn: 'cfg-img-reveal-key-btn', input: 'cfg-img-key' },
  // 语音合成原先自带一对「显示 / 隐藏」按钮（settings-voice.js 里的旧实现），
  // 2026-10-01 并入这里：那对按钮的"隐藏"会把用户刚粘进去的新 Key 盖成 ******，
  // 而 ****** 在服务端是"保持不变"—— 等于静默丢弃他刚输入的值。
  { btn: 'tts-reveal-key-btn', input: 'cfg-tts-key', note: 'tts-key-hint' }
];

// A revealed credential is for display only. Scope it to this exact DOM node,
// never to a reusable element id. Probes and commits share the same read rule.
function enteredCredential(selector) {
  const input = $(selector);
  const raw = String(input?.value || '').trim();
  const owner = boundCredentials.get(input);
  if (raw && raw !== '******' && (owner?.current() === false || (deviceCredential(input?.id) && !owner))) {
    // An asynchronously resolved keyless preset rejects the same draft,
    // but the user should clear the field, never re-enter the credential.
    const message = input.id === 'cfg-img-key' && $('#cfg-img-service')?.dataset?.presetStatus === 'no-key'
      ? '当前图片服务不需要密钥，请清空图片密钥或切换服务。'
      : '服务地址已变化，请核对凭据后重新输入。';
    throw Object.assign(new Error(message), { reviewHint: message });
  }
  return !raw || raw === '******' || raw === revealedValues.get(input)?.trim() ? '' : raw;
}

enteredCredential.deviceKeys = 1;
enteredCredential.resetDeviceKeys = () => {
  for (const { input } of KEY_TOGGLES) {
    if (deviceCredential(input)) boundCredentials.get($('#' + input))?.reset();
  }
};

const deviceCredential = id => Object.hasOwn(SEARCH_KEY_FIELDS, id) || id === 'cfg-obtoken' || id === 'cfg-obhttptoken';
const pendingReveals = new WeakMap();
const boundCredentials = new WeakMap();
const guardedCredential = id => /^(?:cfg-(?:asr-(?:key|secretid|secretkey)|tts-key|img-key|fallback-apikey))$/.test(id);

function credentialAddress(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function sameSavedCredential(id) {
  const config = state.config;
  const value = name => $('#' + name)?.value;
  const same = (input, saved) => credentialAddress(value(input)) === credentialAddress(saved);
  if (Object.hasOwn(SEARCH_KEY_FIELDS, id)) return value('cfg-searchprovider') === SEARCH_KEY_FIELDS[id];
  if (id === 'cfg-obtoken' || id === 'cfg-obhttptoken') {
    return keyTargets(id).every(name => {
      const saved = name === 'cfg-wsurl' ? config?.onebot?.wsUrl : config?.onebot?.httpUrl;
      return value(name) === String(saved || '');
    });
  }
  if (id.startsWith('cfg-asr-')) {
    const service = ASR_SERVICES.find(item => item.id === value('cfg-asr-service'));
    return value('cfg-asr-mode') !== 'local' && service?.provider === config?.asr?.provider
      && same('cfg-asr-baseurl', config?.asr?.baseUrl);
  }
  if (id === 'cfg-tts-key') {
    const selected = value('cfg-tts-service');
    const saved = config?.tts?.currentService || config?.tts?.service;
    return !!selected && (!saved || selected === saved) && same('cfg-tts-baseurl', config?.tts?.baseUrl);
  }
  if (id === 'cfg-img-key') return same('cfg-img-baseurl', config?.imageGen?.baseUrl);
  if (id === 'cfg-fallback-apikey') {
    const fallback = config?.api?.fallback?.baseUrl;
    return same('cfg-fallback-baseurl', fallback) && (fallback || same('cfg-baseurl', config?.api?.baseUrl));
  }
  return true;
}
function keyTargets(id) {
  if (id.startsWith('cfg-asr-')) return ['cfg-asr-mode', 'cfg-asr-service', 'cfg-asr-baseurl'];
  if (id === 'cfg-tts-key') return ['cfg-tts-service', 'cfg-tts-baseurl'];
  if (id === 'cfg-img-key') return ['cfg-img-service', 'cfg-img-baseurl'];
  if (id === 'cfg-apikey') return ['cfg-provider', 'cfg-baseurl', 'new-service-preset'];
  if (id === 'cfg-fallback-apikey') return ['cfg-provider', 'cfg-baseurl', 'cfg-fallback-baseurl'];
  if (id === 'cfg-obtoken') return state.credentialForm?.config?.onebot?.hasHttpAccessToken
    ? ['cfg-wsurl'] : ['cfg-wsurl', 'cfg-httpurl'];
  if (id === 'cfg-obhttptoken') return ['cfg-httpurl'];
  return ['cfg-searchprovider'];
}

// 每次挂载的表单独占一个作用域。地址和密钥各自有代次，改回原值也不让旧结果复活。
// 不把密钥放进 state、dataset 或弹窗参数。请求当次读取，换目标后立即丢弃。
function bindProviderOwner(field, toggle) {
  const address = $('#cfg-baseurl');
  if (!address) return;
  const provider = $('#cfg-provider');
  const preset = $('#new-service-preset');
  const clean = v => String(v || '').trim().replace(/\/+$/, '');
  const base = () => String(address.value || '').trim();
  const target = () => JSON.stringify([provider?.value, preset?.value, clean(base())]);
  const alert = text => {
    const hint = $('#provider-action-hint');
    if (hint) hint.textContent = text;
    state.lastProviderHint = '';
  };
  const refill = '服务已更换，请重新填写这家的 API Key。';
  const refresh = '页面版本或服务信息已变化，请保留草稿，刷新后再操作。';
  let previous = target(), generation = 0;
  const active = new Map();
  let list; // 只保留最近一次有效的列表，换目标或换密钥时释放。
  function issue(models, current) { list = { models, current }; }
  function accepts(models) { return list?.models === models && list.current(); }
  const mounted = () => field === $('#cfg-apikey') && field.isConnected !== false
    && address === $('#cfg-baseurl') && provider === $('#cfg-provider') && preset === $('#new-service-preset');
  function invalidate() {
    generation++;
    list = null;
    for (const task of active.values()) task.finish();
    state.lastProbeNote = '';
    const note = $('#probe-thinking-result');
    if (note) { note.hidden = true; note.textContent = ''; }
    const result = $('#provider-test-result');
    if (result) result.textContent = '';
    alert('');
  }
  function reconcile() {
    if (!mounted() || previous === target()) return;
    previous = target();
    invalidate();
    pendingReveals.delete(field);
    preShowValues.delete(field);
    revealedValues.delete(field);
    field.value = '';
    field.type = 'password';
    toggle.dataset.revealed = '0';
    toggle.textContent = '显示';
    alert(refill);
  }
  const original = state.config;
  let revision = api.configRevision?.(original);
  function snapshot() {
    return mounted() && state.config === original && revision === api.configRevision?.(original)
      && api.protection === 'scoped-v1' && !state.providerCatalogUnavailable;
  }
  function savedTarget() {
    const pid = state.config?.api?.provider || '';
    const saved = pid && (state.providers || []).find(p => p.id === pid);
    return snapshot() && String(provider?.value || '') === pid
      && clean(base()) === clean(state.config?.api?.baseUrl)
      && (!pid || (saved && clean(saved.baseURL) === clean(base())));
  }
  function begin(button) {
    reconcile();
    if (!mounted() || active.has(button)) return null;
    if (!snapshot()) { alert(refresh); return null; }
    const baseUrl = base();
    if (!clean(baseUrl)) { alert('请填写完整的服务地址。'); return null; }
    const epoch = generation;
    const baseline = revision;
    const form = state.credentialForm;
    const scope = state.settingsScope();
    const apiKey = enteredCredential('#cfg-apikey');
    const label = button.textContent;
    const model = $('#cfg-model')?.value;
    const task = {
      configSnapshot: state.config,
      body: { baseUrl, apiKey, ...(apiKey ? { keyTarget: baseUrl } : {}) },
      acceptProbe(response) {
        if (!this.current() || !api.acceptProbe?.(original, response)) return;
        revision = api.configRevision(original);
        if (form && form === state.credentialForm && form.config === original && form.epoch === state.settingsFormEpoch
          && form.revision === baseline && form.section === 'api') form.revision = revision;
      },
      current: () => epoch === generation && snapshot() && baseline === revision && scope.current()
        && previous === target() && apiKey === enteredCredential('#cfg-apikey') && model === $('#cfg-model')?.value,
      finish() {
        if (active.get(button) !== task) return;
        active.delete(button);
        button.disabled = false;
        button.textContent = label;
      }
    };
    active.set(button, task);
    button.disabled = true;
    return task;
  }
  for (const el of [address, provider, preset]) {
    el?.addEventListener('input', reconcile);
    el?.addEventListener('change', reconcile);
  }
  field.addEventListener('input', () => { invalidate(); reconcile(); });
  // 资源滚动发布时，旧绑定没有完整地址校验。先在捕获阶段拦住，不能交给旧处理器。
  for (const selector of ['#test-provider-btn', '#fetch-current-models-btn', '#probe-thinking-btn', '#confirm-add-provider-btn']) {
    const btn = $(selector);
    btn?.addEventListener('click', ev => {
      if (btn.providerGuard === 1) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      alert(refresh);
    }, true);
  }
  field.providerOwner = { begin, snapshot, reconcile, savedTarget, issue, accepts, clean, refresh };
}

// 只有当前表单确认保存成功才能更新 credentialForm。后台重读不能给旧输入框续期。
// WS 令牌可能同时发往 HTTP。没有独立 HTTP 令牌时，任一地址变化都要重新输入。
function bindDeviceCredential(id, field, btn) {
  const epoch = state.settingsFormEpoch;
  const section = Object.hasOwn(SEARCH_KEY_FIELDS, id) ? 'search' : 'onebot';
  const names = id === 'cfg-obtoken' ? ['cfg-wsurl', 'cfg-httpurl'] : keyTargets(id);
  const targets = names.map(name => $('#' + name));
  const target = () => JSON.stringify(keyTargets(id).map(name => $('#' + name)?.value));
  let prior = target();
  function current() {
    const form = state.credentialForm;
    return Boolean(form?.revision) && form.epoch === epoch && epoch === state.settingsFormEpoch && state.tab === 'settings'
      && form.section === section && section === state.settingsSection && form.config === state.config
      && form.revision === api.configRevision?.(form.config) && api.deviceReady?.(form.config, 'keys') === true
      && field === $('#' + id) && field.isConnected !== false && prior === target()
      && (section !== 'search' || sameSavedCredential(id))
      && targets.every((node, i) => node && node === $('#' + names[i]));
  }
  function cancel() {
    if (pendingReveals.delete(field)) btn.textContent = '显示';
  }
  function reset() {
    cancel();
    prior = target();
    preShowValues.delete(field);
    revealedValues.delete(field);
    const name = SEARCH_KEY_FIELDS[id];
    field.value = name && state.credentialForm?.config?.webSearch?.[name]?.hasApiKey ? '******' : '';
    const note = field.closest?.('.field')?.querySelector?.('.key-toggle-note');
    if (note) note.textContent = '';
    field.type = 'password';
    btn.dataset.revealed = '0';
    btn.textContent = '显示';
  }
  function edit() { cancel(); prior = target(); }
  field.addEventListener('input', edit);
  field.addEventListener('change', edit);
  function changed() {
    if (prior !== target()) reset();
  }
  for (const node of targets) {
    node?.addEventListener('input', changed);
    node?.addEventListener('change', changed);
  }
  boundCredentials.set(field, { current, reset });
}

function bindKeyToggles() {
  for (const entry of KEY_TOGGLES) {
    const btn = $(`#${entry.btn}`);
    // 设置页每次重渲染都会给新元素重新调用本函数；同一个按钮上若已接过就跳过
    // （标记落在按钮上，重渲染后按钮是新的、标记自然消失）。
    if (!btn || btn.dataset.keyToggleBound === '1') continue;
    btn.dataset.keyToggleBound = '1';
    const field = $('#' + entry.input);
    if (field && deviceCredential(entry.input)) {
      bindDeviceCredential(entry.input, field, btn);
    } else if (field) {
      const guarded = guardedCredential(entry.input);
      const snapshot = state.config;
      const target = () => JSON.stringify(keyTargets(entry.input).map(id => {
        const value = $('#' + id)?.value;
        return id.endsWith('baseurl') ? credentialAddress(value) : value;
      }));
      let prior;
      if (guarded) boundCredentials.set(field, {
        current: () => state.config === snapshot && (prior === undefined || prior === target())
      });
      field.addEventListener('input', () => {
        pendingReveals.delete(field);
        if (guarded) prior = target();
      });
      if (entry.input === 'cfg-apikey') bindProviderOwner(field, btn);
      const invalidate = () => {
        pendingReveals.delete(field);
        if (guarded && prior !== undefined && prior !== target()) {
          if (field.value !== '******') field.value = '';
          prior = undefined;
        }
        if (btn.dataset.revealed !== '1') return;
        if (field.value === revealedValues.get(field)) field.value = '';
        field.type = 'password';
        btn.dataset.revealed = '0';
        btn.textContent = '显示';
        preShowValues.delete(field);
      };
      if (entry.input !== 'cfg-apikey') for (const id of keyTargets(entry.input)) {
        const target = $('#' + id);
        target?.addEventListener('input', invalidate);
        target?.addEventListener('change', invalidate);
      }
    }
    // 监听器本身是 async 并 await 处理函数：渲染测试要 await 这个返回值才看得到结果
    // （写成"发出去不管"的话，用例会读到还没写完的 DOM，表现为"点了没反应"）。
    btn.addEventListener('click', async () => {
      if (btn !== $('#' + entry.btn) || field !== $('#' + entry.input)) return;
      await handleKeyToggle(entry).catch(() => { /* 取不到就维持原样 */ });
    });
  }
}

/**
 * 点一下按钮：在**点击时**重新取 DOM 节点，而不是绑定时捕获 —— 设置页会整段重渲染
 * （切换分区、保存后刷新），绑定时捕获到的可能已经是脱离文档的旧节点，表现为
 * "点了没反应 / 字段没变"（2026-10-01 实测：渲染用例里就是这样红的）。
 */
/**
 * 「显示」取回的明文按输入框缓存：隐藏时要拿它比对"用户是不是改过"，
 * 有缓存就不必再向受守卫端点要一次 —— 每次回读都是一次"把明文密钥投到前端"的动作。
 */
const revealedValues = new WeakMap();
/** 「显示」之前框里是什么（掩码、空串、或用户已经输了一半的新 Key）：隐藏时还原它。 */
const preShowValues = new WeakMap();

/**
 * 提示位：配了 note 就用模板里的元素；没配的当场挂一个。
 *
 * 为什么不在模板里给 15 个开关各补一个 `<div class="hint" id="…">`：模板散在五个页面，
 * 补 id 只是把"以后新加密钥又忘了配提示"的老问题复制一遍；现挂天然覆盖所有开关，
 * 且随模板重渲染一起重建（同一个字段块里只留一个，用类名去重）。
 * 字段块取 `.field`；没有 `.field` 的布局退回输入框的直接父节点（提示会贴着那一行显示）。
 * 渲染测试的 DOM 垫片没有真正的父子关系（closest 恒 null）：退化到按 id 取，
 * 垫片对同一 selector 返回同一个元素，写入照样能被断言。
 */
function resolveNoteEl(inputId, configuredId) {
  if (configuredId) {
    const byId = $(`#${configuredId}`);
    if (byId) return byId;
  }
  const input = $(`#${inputId}`);
  const host = input?.closest?.('.field') || input?.parentElement || null;
  if (host && typeof document.createElement === 'function' && typeof host.appendChild === 'function') {
    const existing = typeof host.querySelector === 'function' ? host.querySelector('.key-toggle-note') : null;
    if (existing) return existing;
    const slot = document.createElement('div');
    slot.className = 'hint key-toggle-note';
    host.appendChild(slot);
    return slot;
  }
  return $(`#${inputId}-note`);
}

async function handleKeyToggle({ btn: btnId, input: inputId, hideTo = '******', note = '' }) {
  const input = $(`#${inputId}`);
  const btn = $(`#${btnId}`);
  if (!input || !btn) return;
  input.providerOwner?.reconcile();
  const noteEl = resolveNoteEl(inputId, note);
  // 显示/隐藏的判据用按钮上的标记，**不读 input.type** —— 渲染测试用的 DOM 垫片
  // （test/render-test.mjs）不把 type="password" 属性映射成 .type 属性，读它永远得到
  // undefined，于是"显示"会走进隐藏分支（2026-10-01 实测踩到）。标记落在按钮上，
  // 设置页重渲染后按钮是新的、标记自然清零。
  const deviceKey = deviceCredential(inputId);
  if (pendingReveals.delete(input) && deviceKey) {
    btn.textContent = '显示';
    return;
  }
  const show = btn.dataset.revealed !== '1';
  if (show) {
    if (deviceKey && !boundCredentials.get(input)?.current()) {
      if (noteEl) noteEl.textContent = '配置或页面版本已变化，请保留草稿并刷新后再试。';
      return;
    }
    const before = input.value || '';
    const known = revealedValues.get(input) ?? '';
    // 用户在这个框里输了一半（既不是空、也不是掩码、也不是上次显示出来的那串明文）时，
    // 只切明文让他看清自己输的，**不要**用服务端回读的值盖掉 —— 那是未保存的用户输入。
    const typedByUser = Boolean(before) && before !== '******' && before !== known;
    if (typedByUser) {
      preShowValues.set(input, before);
      input.type = 'text';
      btn.textContent = '隐藏';
      btn.dataset.revealed = '1';
      return;
    }
    // 先把明文取回来**再**翻按钮状态（2026-10-01 审查）：原来是先翻再 await，端点 401 /
    // 网络失败时按钮已经写着「隐藏」、框里却还是掩码，用户会以为"显示成功了但没值"，
    // 再点一下走的是隐藏分支、更莫名其妙。取不到就什么都不动，只把原因写进提示。
    if ((deviceKey && !sameSavedCredential(inputId))
        || (inputId === 'cfg-apikey' && !input.providerOwner?.savedTarget())
        || (guardedCredential(inputId) && (api.protection !== 'scoped-v1'
          || !sameSavedCredential(inputId) || !boundCredentials.get(input)?.current()))) {
      if (noteEl) noteEl.textContent = '读取失败：当前地址没有保存过可显示的密钥，请重新输入。';
      return;
    }
    const pending = {};
    pendingReveals.set(input, pending);
    if (deviceKey) btn.textContent = '取消';
    const config = deviceKey ? state.credentialForm.config : state.config;
    const provider = config?.api?.provider;
    const scope = state.settingsScope?.();
    const revision = api.configRevision?.(config);
    const targets = keyTargets(inputId).map(id => $('#' + id));
    const values = targets.map(node => node?.value);
    const currentRequest = () => pendingReveals.get(input) === pending && input.isConnected !== false
      && input === $('#' + inputId) && btn === $('#' + btnId) && (input.value || '') === before
      && (!deviceKey || (boundCredentials.get(input)?.current() && sameSavedCredential(inputId)))
      && (inputId !== 'cfg-apikey' || input.providerOwner?.savedTarget())
      && config === state.config && provider === config?.api?.provider
      && scope?.current() !== false && revision === api.configRevision?.(config)
      && targets.every((node, index) => node?.value === values[index]);
    let real;
    try {
      real = await fetchRealKey(inputId, config);
      if (!currentRequest()) return;
    } catch (error) {
      if (currentRequest() && noteEl) noteEl.textContent = error?.status === 409
        ? '配置已变化，请保留草稿并刷新后再试。' : '读取失败，请核对权限后重试。';
      return;
    } finally {
      if (pendingReveals.get(input) === pending) {
        pendingReveals.delete(input);
        if (deviceKey) btn.textContent = '显示';
      }
    }
    preShowValues.set(input, before);
    revealedValues.set(input, real);
    input.value = real;
    input.type = 'text';
    btn.textContent = '隐藏';
    btn.dataset.revealed = '1';
    if (noteEl) noteEl.textContent = real ? '' : '这一家还没有保存过 Key';
    return;
  }
  // 切回密码态
  const current = input.value || '';
  const real = revealedValues.get(input) ?? '';
  const before = preShowValues.get(input) ?? '';
  revealedValues.delete(input);
  preShowValues.delete(input);
  input.type = 'password';
  if (current !== real) {
    // 显示期间内容被改过（用户粘了新 Key，或本来就是他自己输的）→ 原样保留。
    // 这里**不能**无脑写 hideTo：掩码在服务端是"保持不变"，盖下去等于把刚输入的新 Key
    // 静默丢弃（旧实现就是这么干的，2026-10-01 审查）。
    input.value = current;
  } else if (real) {
    input.value = hideTo;     // 没改过、确实取回过明文 → 掩码（OneBot 是空串）
  } else {
    input.value = before;     // 什么都没取回 → 还原显示前的样子
  }
  btn.textContent = '显示';
  btn.dataset.revealed = '0';
}

export { bindKeyToggles, enteredCredential, fetchRealKey };
