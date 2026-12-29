import { THEME_VALUES, THEME_ICON, THEME_LABEL } from '../core/constants.js';
import { $ } from '../core/dom.js';
import { iconSvg } from '../core/icons.js';
import { appearanceAttrs, appearancePatch, appearanceVars, resolveAppearance } from '../core/appearance.js';
import { applyWithReveal } from '../core/theme-transition.js';
import { api } from '../core/api.js';

/** 读取当前主题设置（localStorage 优先，其次上次同步到的后端值，再其次默认浅色）。 */
function readThemePreference() {
  try {
    const v = localStorage.getItem('qqa-theme');
    if (THEME_VALUES.includes(v)) return v;
    // 与首屏脚本同一优先级：没有本机显式选择时，用上次同步下来的后端值（否则首屏按它画、
    // 模块却按默认浅色纠正，等于闪一下）。'system' 也认 —— 交给 resolveTheme 按系统解析。
    const server = localStorage.getItem('qqa-theme-server');
    if (THEME_VALUES.includes(server)) return server;
  } catch { /* 隐私模式下 localStorage 可能不可用 */ }
  // 与 DEFAULTS.mode / index.html 的首屏脚本同一口径（2026-10-19：默认浅色）
  return 'light';
}

/** 应用主题到 <html>，并同步按钮图标。 */
function paintTheme(pref, { resolveTheme }) {
  const actual = resolveTheme(pref);
  document.documentElement.setAttribute('data-theme', actual);
  const btn = $('#theme-btn');
  if (btn) {
    // 主题按钮也是 SVG 图标：原来这里塞 emoji（🌙/☀️/🖥️），各系统形状不一、还自带配色
    btn.innerHTML = iconSvg(THEME_ICON[pref] || THEME_ICON.dark, { size: 17 });
    btn.title = `当前${THEME_LABEL[actual] || '浅色'}模式（点击切换黑夜 / 白天）`;
  }
  const topBtn = $('#aichan-daynight-btn');
  if (topBtn) {
    const isDark = actual === 'dark';
    topBtn.innerHTML = iconSvg(isDark ? 'sun' : 'moon', { size: 16 });
    const tip = isDark ? '切换至白天模式' : '切换至黑夜模式';
    topBtn.title = tip;
    topBtn.setAttribute('aria-label', tip);
    topBtn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
    topBtn.dataset.mode = actual;
  }
  try { localStorage.setItem('qqa-theme', pref); } catch { /* 忽略 */ }
}

/**
 * 外观设置（明暗 / 色板 / 强调色 / 背景 / 排版 / 微调 / 顶栏 / 无障碍）：localStorage 先落一次
 * "立刻生效"，拉到 config.ui 之后再以服务端为准覆盖一次（跨设备同步）。
 * 都失效时用默认值 —— 外观绝不该让控制台起不来。
 */
function readLocalAppearance() {
  try {
    const raw = localStorage.getItem('qqa-appearance');
    if (raw) return JSON.parse(raw);
  } catch { /* 隐私模式 */ }
  return {};
}

/**
 * 把一份外观配置套到 <html> 上。
 * 两条通道：CSS 变量走内联样式（强调色的派生色要算，只能给值），其余轴走 data-* 属性
 * （色板 / 深色强度 / 侧栏样式 / 背景 / 字体 / 密度 / 动效 / 对比度）—— 属性能让 CSS
 * 选择器直接命中，省得每个轴都往内联样式里塞变量。
 * 变量值为 null 表示"移除这条内联属性"：主题微调的「重置」就是靠它把控制权还给色板。
 * data-theme 交给 applyTheme（它还要跟着"跟随系统"换按钮图标），这里不重复设。
 */
function paintAppearance(pref, { state, applyTheme }) {
  const app = resolveAppearance(pref);
  const root = document.documentElement;
  // 应用即同步"想要的外观"：setAppearance 的合并基准就是它（见那里的注释）
  desiredAppearance = appearancePatch(app);
  for (const [k, v] of Object.entries(appearanceVars(app))) {
    if (v === null) root.style.removeProperty(k);
    else root.style.setProperty(k, v);
  }
  for (const [k, v] of Object.entries(appearanceAttrs(app))) {
    if (v) root.setAttribute(`data-${k}`, v);
    else root.removeAttribute(`data-${k}`);
  }
  applyTheme(app.mode);
  try { localStorage.setItem('qqa-appearance', JSON.stringify(appearancePatch(app))); } catch { /* 忽略 */ }
  state.appearance = app;
  // 广播一次"外观已生效"。走波纹时这个函数是在浏览器的更新回调里跑的（比调用点晚几十~几百
  // 毫秒），所以"调用点之后立刻刷新界面"是不可靠的 —— 设置页的选中态与色板预览必须挂在这里，
  // 否则会出现"生效值和亮着的那一格不一致"（实测：连点强调色后色值对了、高亮停在中间那个）。
  try { document.dispatchEvent(new CustomEvent('qqa:appearance')); } catch { /* 老浏览器没有 CustomEvent 也不影响外观本身 */ }
  return app;
}

/**
 * "想要的外观"（= 合并基准）。
 * 为什么不能直接用已生效的那份：走波纹时 applyAppearance 是被延后到浏览器的更新回调里执行的，
 * 在那之前 state.appearance 还是旧值。若以旧值做基准，回调一跑就会把用户紧接着做的下一次
 * 修改覆盖掉（实测：快速连点三个配色方案，最后生效的是第一个）。
 * 所以基准取"最近一次想要的状态"：连续操作会累积，延迟执行的回调拿到的也是最新的那一份。
 */
let desiredAppearance = null;

/** 当前生效的外观（还没算过就先从 localStorage 算一份）。 */
function readCurrentAppearance({ state, getAppearancePref }) {
  return state.appearance || resolveAppearance(getAppearancePref());
}

/**
 * 改外观：合并 → 套用 → 存本机（不发请求）。
 * 外观遵循设置页的统一契约"点了就生效，点保存才落服务器"，所以这里不 POST ——
 * 否则拖一下滑条就是一串请求。`reveal` 只给离散的颜色/明暗变更用：换主题、换强调色、
 * 换色板走 View Transitions 的圆形波纹；连续型控件（滑条）不要开，否则拖一下就闪一次。
 */
function mergeAppearance(patch, ev, reveal, { applyAppearance, currentAppearance }) {
  desiredAppearance = { ...(desiredAppearance || appearancePatch(currentAppearance())), ...patch };
  // 注意 run 读的是 desiredAppearance 而不是快照：波纹的回调可能在几十~几百毫秒后才执行，
  // 那期间用户还可能再点一次 —— 那时要应用的是"最新那一份"，不是排队时的那一份。
  const run = () => applyAppearance(desiredAppearance);
  if (reveal) applyWithReveal(run, ev);
  else run();
  return desiredAppearance;
}

/**
 * 侧栏"固定"按钮的当前态（图标点亮 + 无障碍属性 + 提示文案）。
 * 与外观面板里那个开关同源（currentAppearance().sidebarPinned），所以两边永远一致。
 */
function paintSidePin({ currentAppearance }) {
  const btn = $('#side-pin-btn');
  if (!btn) return;
  const pinned = currentAppearance().sidebarPinned === true;
  btn.classList.toggle('pinned', pinned);
  btn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
  const label = pinned ? '取消固定侧栏（改回悬停展开）' : '固定侧栏（常驻展开）';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

/**
 * 点侧栏的图钉：立刻生效（localStorage）+ 尽力写回服务端。
 * 写回这一步与顶栏主题按钮同一口径（那边也是 POST /api/config 的 ui.theme）——
 * 不然在侧栏钉住、刷新一次又变回图标条（服务端那份没变）。
 */
function togglePinnedSidebar({ currentAppearance, setAppearance, syncSideRailButton }) {
  const next = currentAppearance().sidebarPinned !== true;
  setAppearance({ sidebarPinned: next });
  syncSideRailButton();
  api('/api/config', { method: 'POST', body: JSON.stringify({ ui: { sidebarPinned: next } }) })
    .catch(() => { /* 后端不可达时静默：本地已经生效 */ });
}

/** 点击白天 / 黑夜切换按钮：直接在浅色与深色之间切换（流体倒水转场自按钮处铺满全屏）。 */
function cyclePreferredTheme(ev, { setAppearance }) {
  const resolved = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  const next = resolved === 'dark' ? 'light' : 'dark';
  setAppearance({ mode: next }, ev, { reveal: true });
  // 尽力同步到后端，失败不影响本地使用
  api('/api/config', { method: 'POST', body: JSON.stringify({ ui: { theme: next } }) })
    .catch(() => { /* 后端不可达时静默：localStorage 已经生效 */ });
}

export { readThemePreference, paintTheme, readLocalAppearance, paintAppearance, readCurrentAppearance, mergeAppearance, paintSidePin, togglePinnedSidebar, cyclePreferredTheme };
