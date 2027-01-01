import { $, esc } from '../core/dom.js';
import { api } from '../core/api.js';

function readSettingsBundle() {
  const config = api('/api/config');
  return Promise.all([
    config,
    api('/api/persona-templates').catch(() => ({ templates: [], failed: true })),
    config.then(configSnapshot => api('/api/providers', { configSnapshot }))
      .catch(() => ({ providers: [], failed: true })),
    config.then(configSnapshot => api('/api/vision/results', { configSnapshot, cache: 'no-store' }))
      .catch(() => ({ results: {}, scanning: false })),
    (api.readPrices ? config.then(cfg => api.readPrices(cfg)) : api('/api/model-prices')).catch(() => ({ prices: [], current: null }))
  ]);
}

function showSettingsBundle([cfg, tplData, provData, visionData, priceData], {
  state, syncGraduatedFeatureNavigation, applyAppearance, getThemePref, renderSettings
}) {
  state.config = cfg;
  // 配置已从服务端重读，页面上任何"未保存"提示都不再成立（切走再回来时尤其明显）。
  state.settingsDirty = false;
  state.modelReplacementDirty = {};
  state.modelReplacementTriggerDirty = {};
  // 外观以服务端为准再套一次（localStorage 那份只是"打开就生效"的快速通道）。
  // ⚠️ 但**明暗不能跟着服务端回放**：顶栏的主题按钮只写 localStorage（不落服务端配置），
  //    进设置页时若直接 applyAppearance(cfg.ui)，服务端存着的旧 mode 会把它盖回去 ——
  //    表现为"浅色模式下点设置自动变深色"（2026-10-19 用户实测）。与启动时同口径：
  //    其余轴按服务端，mode 用当前本地偏好，theme 传 undefined 防止它再覆盖一次。
  applyAppearance({ ...(cfg?.ui || {}), mode: getThemePref(), theme: undefined });
  syncGraduatedFeatureNavigation(cfg);
  state.providerCatalogUnavailable = provData?.failed === true || !Array.isArray(provData?.providers);
  state.providers = state.providerCatalogUnavailable ? [] : provData.providers;
  state.magpieStatus = provData?.magpie || null;
  state.visionResults = visionData.results || {};
  state.visionScanning = !!visionData.scanning;
  state.modelPrices = priceData || { prices: [], current: null };
  state.personaTemplates = {};
  state.personaTemplatesVersion = (state.personaTemplatesVersion || 0) + 1;   // 卡库变了：让卡库/正文的缓存指纹失效
  state.personaTemplatesFailed = tplData.failed === true;
  for (const t of tplData.templates || []) state.personaTemplates[t.id] = {
    name: t.name, text: t.text, customRules: t.customRules || '',
    behaviorProfile: t.behaviorProfile || 'legacy', builtin: !!t.builtin
  };
  renderSettings();
}

function readIdentityBundle(state) {
  const query = encodeURIComponent(state.identityFeatureQuery || '');
  return Promise.all([
    api('/api/config'),
    api('/api/identity-pilot/status'),
    api(`/api/assets/identities?limit=500&query=${query}`),
    api(`/api/assets/memory?query=${query}&limit=500`),
    api('/api/chats').catch(() => ({ chats: [] }))
  ]);
}

function readIncidentBundle(state) {
  const params = new URLSearchParams({ limit: '200' });
  if (state.incidentState) params.set('state', state.incidentState);
  if (state.incidentSeverity) params.set('severity', state.incidentSeverity);
  if (state.incidentQuery) params.set('query', state.incidentQuery);
  return Promise.all([
    api('/api/config'),
    api(`/api/incidents?${params}`)
  ]);
}

function readFriendBundle() {
  return Promise.all([
    api('/api/config'),
    api('/api/identity-pilot/status')
  ]);
}

function refreshFriendLists(status, { loadIncomingFriendRequests, loadFriendProposals, loadFriendOpportunities }) {
  // 三个列表各自把失败显示在自己的框里（各自的 try/catch）：用 allSettled 而不是 all，
  // 一个接口出错不会把整页（含下面的设置表单与刷新按钮）换成一整块错误信息。
  return Promise.allSettled([
    loadIncomingFriendRequests(status),
    loadFriendProposals(status),
    loadFriendOpportunities(status)
  ]);
}

function showBundleFailure(error, setBoxError) {
  // 配置接口是这一页的根数据，挂掉时整页渲染不了：要**看得见**地说一句，
  // 而不是留一个未处理的 Promise 拒绝（控制台里静默一片、页面还是上一次的内容）。
  // 其余四个接口各自带 .catch，所以只有 /api/config 会走到这里（2026-10-08 二轮审查）。
  setBoxError($('#settings-form'), `<div class="empty-hint">读取配置失败：${esc(error?.message || error)}</div>`);
}

function beginIdentityView(state) {
  const box = $('#identity-page');
  if (!box) return;
  // 竞态：连点两次筛选时，先发的请求后到会把后发的结果盖回去（2026-10-04 复审 P3）
  const token = ++state.identityLoadToken;
  if (!box.__renderedHtml) box.innerHTML = '<div class="empty-hint">正在读取人物与旧印象…</div>';
  return { box, token };
}

function applyIdentityView(token, [cfg, status, identities, memories, chats], options, { state, syncGraduatedFeatureNavigation, renderIdentityFeaturePage }) {
  if (token !== state.identityLoadToken) return;
  if (state.tab !== 'identity') return;
  state.config = cfg;
  state.chats = chats.chats || state.chats;
  syncGraduatedFeatureNavigation(cfg);
  renderIdentityFeaturePage(status, identities, memories, options);
}

function failIdentityView({ token, box }, error, state, setBoxError) {
  // 序号守卫不能只护成功分支：重叠加载时**旧的那份**在新的已经渲染之后才失败，
  // 不挡的话「读取失败」会把后发的好结果整个盖掉（2026-10-04 复审 P2）。
  if (token !== state.identityLoadToken) return;
  setBoxError(box, `<div class="empty-hint">人物统一印象读取失败：${esc(error.message)}</div>`);
}

function beginIncidentView(state) {
  const box = $('#incident-page');
  if (!box) return;
  // 竞态：连点两次筛选时，先发的请求后到会把后发的结果盖回去（2026-10-04 复审 P3）
  const token = ++state.incidentLoadToken;
  if (!box.__renderedHtml) box.innerHTML = '<div class="empty-hint">正在读取异常日志…</div>';
  return { box, token };
}

function applyIncidentView(token, [cfg, data], options, { state, syncGraduatedFeatureNavigation, renderIncidentFeaturePage }) {
  if (token !== state.incidentLoadToken) return;
  if (state.tab !== 'incidents') return;
  state.config = cfg;
  syncGraduatedFeatureNavigation(cfg);
  renderIncidentFeaturePage(cfg, data.status || {}, data.incidents || [], options);
}

function failIncidentView({ token, box }, error, state, setBoxError) {
  if (token !== state.incidentLoadToken) return;   // 同上：过期失败不许盖掉新结果
  setBoxError(box, `<div class="empty-hint">异常日志读取失败：${esc(error.message)}</div>`);
}

function beginFriendView() {
  const box = $('#friend-page');
  if (!box) return;
  if (!box.__renderedHtml) box.innerHTML = '<div class="empty-hint">正在读取好友工作流…</div>';
  return box;
}

function failFriendView(box, error, setBoxError) {
  setBoxError(box, `<div class="empty-hint">好友管理读取失败：${esc(error.message)}</div>`);
}

export {
  showBundleFailure, beginIdentityView, applyIdentityView, failIdentityView, beginIncidentView,
  applyIncidentView, failIncidentView, beginFriendView, failFriendView,
  readSettingsBundle, showSettingsBundle, readIdentityBundle, readIncidentBundle, readFriendBundle, refreshFriendLists
};
