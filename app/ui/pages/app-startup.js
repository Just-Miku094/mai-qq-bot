import { api } from '../core/api.js';
import { THEME_VALUES } from '../core/constants.js';
import { $ } from '../core/dom.js';
import { initStyleValues } from '../core/style-values.js';
import { initSelectMenus } from '../core/select-menu.js';
import { initSideNav } from '../core/side-nav.js';
import { initGlassRefract } from '../core/glass-refract.js';

// 升级时旧表单可能已取到，不能依赖新版绑定代码。与 settings-cards 同步。
function protectLegacySettingsState() {
  const form = $('#settings-form');
  if (!form || form.dataset.settingsReadOnly) return;
  form.dataset.settingsReadOnly = '1';
  const block = event => {
    const buttons = '#save-cfg-btn,#reload-cfg-btn,#price-feed-refresh-btn,#daily-moments-preview-btn,' +
      '#daily-moments-run-btn,#moment-publish-draft,#moment-reconcile,#qzi-run-feed-btn,#qzi-run-reply-btn';
    const toggles = '#cfg-identity-pilot-enabled,#cfg-auto-friend-enabled,#cfg-slang-pilot-enabled,' +
      '#cfg-incident-pilot-enabled,#cfg-living-memory-enabled';
    if (!event.target.closest(event.type === 'click' ? buttons + ',' + toggles : toggles)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const hint = $('#cfg-save-result');
    if (hint) hint.textContent = hint.title = '页面组件版本不一致，未提交。请记下改动后刷新。';
  };
  form.addEventListener('click', block, true);
  form.addEventListener('change', block, true);
}

async function initializeConsole({
  closeDialog, initSessionScrollLoader, revealLoadingIfSlow, setLoadingStatus, syncGraduatedFeatureNavigation,
  refreshIntervalMs, readState, refreshPendingBadge, renderSessionList, startListPoller,
  syncPriceDialogBilling, ignoreUpdateVersion, runUpdateFromNotice, deletePriceDialog, savePriceDialog,
  refreshStatus, getThemePref, applyTheme, getAppearancePref, applyAppearance,
  syncSideRailButton, toggleSideRail, cycleTheme, bootLoop, showSettingsSection,
  checkUpdateNotice, connectSSE
}) {
  const initialState = readState();
  if (!initialState.settingsScope || !initialState.settingsRecovery) protectLegacySettingsState();
  initStyleValues();
  // 先在配置就绪之前把轮询跑起来（兜底间隔，见下面 startListPoller 的注释）——
  // 放到这里而不是模块顶层，是因为模块求值期读 state 会踩 TDZ。
  startListPoller();
  // 原生 select 的展开列表接管成主题内的 listbox（幂等，一次性委托）
  initSelectMenus();
  // 主题：先按本地偏好应用（index.html 的内联脚本已做过一次，这里同步按钮图标），
  // 再用后端配置覆盖（若用户换了设备，以后端为准）。
  applyTheme(getThemePref());
  applyAppearance(getAppearancePref());
  // 侧栏：绑定"悬停展开/失焦收起"与滑块对位（幂等，切页签时还会再同步一次）
  initSideNav();
  // 边缘折射：只绑定一次（幂等）。它自己挂 qqa:appearance / resize / DOM 变动的重扫，
  // 所以这里不用在每次 applyAppearance 之后再手动同步一次。
  initGlassRefract();
  try {
    const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)');
    // 仅在"跟随系统"时响应系统主题变化
    mq?.addEventListener?.('change', () => { if (getThemePref() === 'system') applyTheme('system'); });
  } catch { /* 老浏览器不支持 addEventListener，忽略 */ }
  $('#theme-btn')?.addEventListener('click', cycleTheme);
  // 侧栏图钉：点一下切换固定/悬停展开；外观面板改的同一项也要让这颗按钮跟着亮/灭
  $('#side-pin-btn')?.addEventListener('click', toggleSideRail);
  document.addEventListener('qqa:appearance', syncSideRailButton);
  syncSideRailButton();

  // 浮层（模型选择、确认框、定价弹窗…）都能用 Esc 关掉：三个构造器都把"怎么收尾"挂在
  // `.model-modal-close` 那颗按钮上，点它就等于走各家自己的收尾路径（Promise 不会悬着）。
  // 原生 <dialog> 自己处理 Esc，这里只管 .model-modal-overlay 这一类（2026-10-08 审查）。
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const overlays = document.querySelectorAll('.model-modal-overlay');
    overlays[overlays.length - 1]?.querySelector('.model-modal-close')?.click();
  });

  // 「去设置」按钮：全局委托一次。用 closest 现查，所以对"渲染时机"不敏感
  //（换成每页各自绑定，就会出现"某页的按钮点了没反应"）。
  document.addEventListener('click', (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('[data-open-settings]') : null;
    if (!btn) return;
    // 入口不限于按钮：总览页的「去更新 / 看详情」是 <a href="#">，不拦默认行为就会把
    // 地址栏改成 `#` 并塞一条历史记录（对 <button> 调 preventDefault 无副作用）。
    ev.preventDefault();
    showSettingsSection(btn.dataset.openSettings, btn.dataset.settingsAnchor);
  });

  // 「发现新版本」弹窗的三个按钮
  $('#update-notice-later')?.addEventListener('click', () => closeDialog($('#update-notice')));
  $('#update-notice-run')?.addEventListener('click', runUpdateFromNotice);
  $('#update-notice-ignore')?.addEventListener('click', ignoreUpdateVersion);

  // 「给模型定价」弹窗：入口在用量页（未定价提示条）与设置页（价格卡片），
  // 但按钮监听必须在这里一次性绑好 —— 挂在设置页渲染里会导致"从未打开设置页时
  // 弹窗里的按钮点了没反应"。
  $('#price-dialog-save')?.addEventListener('click', savePriceDialog);
  $('#price-dialog-delete')?.addEventListener('click', deletePriceDialog);
  $('#price-dialog-cancel')?.addEventListener('click', () => closeDialog($('#price-dialog')));
  $('#price-dialog-billing')?.addEventListener('change', syncPriceDialogBilling);

  // 地址栏带 ?token= 时先自动登录（供快捷方式/脚本免输令牌）；
  // 成功后清掉地址栏里的明文令牌再重载，避免留在浏览历史里。
  try {
    const u = new URL(location.href);
    const t = u.searchParams.get('token');
    if (t) {
      const res = await fetch('/api/login', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: t })
      });
      if (res.ok) {
        // 只把地址栏里的明文令牌抹掉（不重载页面）：重载会让控制台白屏闪一下。
        // 服务器已在响应里下发 Cookie，抹掉地址栏后继续正常启动即可。
        u.searchParams.delete('token');
        history.replaceState(null, '', u.toString());
        // 兜底：早于这次登录发出的请求可能已经拿到 401 并把登录框弹了出来
        // （令牌此时已经生效，再让人输一遍没有意义）。api() 侧已经用地址栏令牌
        // 避免了这条 401，这里只处理其它来源留下的框。
        const loginDialog = $('#console-login');
        if (loginDialog?.open) loginDialog.close();
      }
    }
  } catch { /* 自动登录失败就按原流程弹登录框 */ }
  // 启动 loading：先等 HTTP 服务可用（页面可能先于服务打开）
  setLoadingStatus('正在启动 QQ Agent 服务…');
  revealLoadingIfSlow();
  if (await bootLoop() === false) return;

  // 主题：以后端配置为准（跨设备同步），仅当后端确实存过才覆盖本地
  try {
    const bootConfig = await api('/api/config');
    const live = readState();
    // 设置已先挂载时，保留表单所绑定的配置及其版本，不用启动快照替换。
    const cfg0 = live.settingsFormEpoch && live.config ? live.config : bootConfig;
    live.config = cfg0;
    syncGraduatedFeatureNavigation(cfg0);
    const t = cfg0?.ui?.theme;
    if (THEME_VALUES.includes(t)) {
      applyTheme(t);
      // 记一份"后端主题"，供下次首屏的内联脚本直接使用（否则会先按系统色画一版再被覆盖）
      try { localStorage.setItem('qqa-theme-server', t); } catch { /* 忽略 */ }
    }
    else if (cfg0 && !('ui' in cfg0)) { /* 后端还没这个字段，保持本地值 */ }
    // 其余外观轴也要在首屏就以后端为准（2026-10-12 审查）：此前只有打开设置页
    // （loadSettings → applyAppearance(cfg.ui)）才会套用，换设备首屏一直是默认外观。
    // 主题不由这里决定：把上面那块已经定下的有效值钉进 mode，让本次覆盖只动其余轴。
    if (cfg0 && 'ui' in cfg0 && cfg0.ui) {
      const effectiveTheme = THEME_VALUES.includes(t) ? t : getThemePref();
      applyAppearance({ ...cfg0.ui, mode: effectiveTheme, theme: undefined });
    }
  } catch { /* 接口不可用就用本地的 */ }

  // 发现新版本提示：打开控制台时查一次（后端缓存 30 分钟），失败静默
  checkUpdateNotice().catch(() => {});

  // 首启引导：关键配置（模型/白名单）没填时留在总览，让「开始使用」清单告诉用户
  // 还差哪几步，而不是直接甩进设置页（那样用户只看到一堆表单，不知道先填哪个）。
  try {
    // 复用上面那次 /api/config 的结果，少一次请求（首屏更快）
    const cfg = readState().config || await api('/api/config');
    const allowReady = (Array.isArray(cfg.allow?.groups) && cfg.allow.groups.length > 0)
      || (Array.isArray(cfg.allow?.private) && cfg.allow.private.length > 0)
      || cfg.allowAllWhenEmpty === true;
    const ready = Boolean(cfg.api?.model) && allowReady;
    if (!ready) {
      // 启动兜底只负责补齐轮询；不要在这里强制切回总览 —— 用户可能已经在首屏
      // 点进了功能页（或从总览清单跳到设置），抢回来会让人刚打开的页面闪回。
      connectSSE();
      refreshStatus();
      startListPoller();   // 配置已就绪，把 4s 兜底轮询校准到 ui.refreshMs
      setInterval(() => { refreshStatus({ light: true }); void refreshPendingBadge(); }, refreshIntervalMs(15000));
      return;
    }
  } catch { /* 按默认流程走 */ }
  refreshStatus();
  setInterval(() => { refreshStatus({ light: true }); void refreshPendingBadge(); }, refreshIntervalMs(15000));
  connectSSE();
  // 首次 startListPoller() 在配置加载前执行，会落到 4000ms 兜底值，导致会话列表每 4 秒重建一次（界面闪烁）；
  // 配置就绪后重新校准一次轮询间隔
  startListPoller();
  // 总览只需要名称，避免并行拉取运行历史、记忆明细和第二份配置。
  // 只有未被其它页面加载过时才填充，慢响应不能覆盖更新的群名。
  const state = readState();
  if (!state.chats.length && state.tab !== 'memory' && state.tab !== 'chats') {
    const initial = state.chats;
    void api('/api/chats').then(data => {
      if (state.chats !== initial || !Array.isArray(data.chats)) return;
      state.chats = data.chats;
      if (state.tab === 'sessions' && state.sessions.length) renderSessionList();
    }).catch(() => {});
  }
  initSessionScrollLoader();
}

export { initializeConsole };
