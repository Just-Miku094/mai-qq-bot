// 双态灵动舱 v6（2026-12-09）：
//   ① 手机端（≤900px）：顶部 54px 单行灵动状态岛 + 底部悬浮液态玻璃 5 键导航坞 + 全部模块 Bento 底部抽屉 + 实时遥测快控抽屉；
//   ② 手机端（≤760px）：全域主从分栏钻取（会话 / 存档 / 会话记忆 / 人物记忆）+ 吸顶毛玻璃返回条 + 同族快切胶囊；
//   ③ PC 端（≥901px）：顶栏左侧动态面包屑 + 可点击遥测快跳 + 一键「专注宽屏（Zen Mode，Alt+Z）」。
// 注意：全部顶层标识符统一以 AC6_ / ac6 开头，避免在 console-side-nav 的共享 vm 沙箱里与其它模块重名。
'use strict';

import { cycleTheme, switchTab } from './app.js';
import { $, esc } from './core/dom.js';
import { iconSvg } from './core/icons.js';
import { state } from './core/state.js';
import { quotaSyncInfo } from './core/pro-quota.js';
import { bindSheetDrag, dismissSurface, presentSurface } from './core/surfaces.js';
import { setHtmlIfChanged } from './core/dom-util.js';

const AC6_ZEN_KEY = 'qqa-ac6-zen';

const AC6_DOCK_TABS = [
  { id: 'overview', label: '总览', icon: 'gauge', match: ['overview'] },
  { id: 'sessions', label: '对话', icon: 'chat', match: ['sessions', 'chats'] },
  { id: 'people-memory', label: '记忆', icon: 'users', match: ['people-memory', 'memory', 'living-memory', 'identity', 'social'] },
  { id: 'settings', label: '设置', icon: 'gear', match: ['settings', 'control'] },
  { id: '__more__', label: '更多', icon: 'sparkles', match: [] }
];

const AC6_NAV_GROUPS = [
  { title: '核心值守', tabs: ['overview', 'sessions', 'chats', 'control'] },
  { title: '记忆与关系', tabs: ['people-memory', 'memory', 'living-memory', 'identity', 'friends', 'social'] },
  { title: '观测与诊断', tabs: ['assets', 'usage', 'incidents'] },
  { title: '扩展与配置', tabs: ['skills', 'plugins', 'settings'] }
];

const AC6_DRILL_VIEWS = [
  {
    viewId: 'view-chats',
    listId: 'chat-list',
    itemsId: 'chat-items',
    itemSel: '.chat-item',
    fallbackTitle: '消息存档'
  },
  {
    viewId: 'view-memory',
    listId: 'memory-list',
    itemsId: 'memory-items',
    itemSel: '[data-chat-key], .memory-item, .list-item, .chat-item, button, li',
    fallbackTitle: '会话记忆'
  },
  {
    viewId: 'view-people-memory',
    listId: 'global-memory-list',
    itemsId: 'global-memory-items',
    extraClickId: 'gm-search-results',
    itemSel: '[data-user-id], [data-key], .gm-item, .gm-result, .list-item, button',
    fallbackTitle: '人物长期记忆'
  }
];

const AC6_PEER_BARS = [
  {
    listId: 'session-list',
    afterSel: '.list-head',
    items: [
      { tab: 'sessions', label: '会话记录' },
      { tab: 'chats', label: '消息存档' }
    ]
  },
  {
    listId: 'chat-list',
    afterSel: '.list-head',
    items: [
      { tab: 'sessions', label: '会话记录' },
      { tab: 'chats', label: '消息存档' }
    ]
  },
  {
    listId: 'global-memory-list',
    afterSel: '.gm-head',
    items: [
      { tab: 'people-memory', label: '人物画像' },
      { tab: 'living-memory', label: '长期语义卡' },
      { tab: 'memory', label: '会话记忆' },
      { tab: 'identity', label: '人物印象' }
    ]
  },
  {
    listId: 'memory-list',
    afterSel: '.list-head',
    items: [
      { tab: 'people-memory', label: '人物画像' },
      { tab: 'living-memory', label: '长期语义卡' },
      { tab: 'memory', label: '会话记忆' },
      { tab: 'identity', label: '人物印象' }
    ]
  }
];

let ac6ZenOn = false;
let ac6ActiveSheet = '';
let ac6KbdTimer = null;
let ac6SyncTimer = null;
const ac6DetailTitles = new Map();

function ac6ReadStorage(key, fallback = '') {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(key) || fallback) : fallback;
  } catch {
    /* 隐私模式或无本地存储时回退默认值 */
    return fallback;
  }
}

function ac6WriteStorage(key, value) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, String(value));
  } catch {
    /* 存储不可写时静默忽略 */
  }
}

function ac6IsNarrow(maxWidth = 900) {
  return typeof window !== 'undefined' && Number(window.innerWidth) > 0 && window.innerWidth <= maxWidth;
}

function ac6ReadTabsMeta() {
  const map = new Map();
  document.querySelectorAll('#tabs > .tab').forEach((btn) => {
    const id = btn.dataset.tab || '';
    if (!id) return;
    const title = btn.querySelector('.tab-label b')?.textContent?.trim() || id;
    const sub = btn.querySelector('.tab-label i')?.textContent?.trim() || '';
    const icon = btn.dataset.icon || 'sparkles';
    const hidden = btn.classList.contains('hidden');
    const active = btn.classList.contains('active');
    map.set(id, { id, title, sub, icon, hidden, active });
  });
  return map;
}

function ac6ActiveTabMeta() {
  const map = ac6ReadTabsMeta();
  for (const meta of map.values()) {
    if (meta.active) return meta;
  }
  return map.get('overview') || { id: 'overview', title: '总览', sub: '机器人与协议端', icon: 'gauge', hidden: false, active: true };
}

function ac6DotClass() {
  const dot = $('#onebot-dot');
  if (!dot) return 'dot-wait';
  if (dot.classList.contains('dot-on')) return 'dot-on';
  if (dot.classList.contains('dot-off')) return 'dot-off';
  return 'dot-wait';
}

function ac6ApplyZen(next, persist = true) {
  ac6ZenOn = Boolean(next);
  if (ac6ZenOn) document.documentElement.setAttribute('data-ac6-zen', '1');
  else document.documentElement.removeAttribute('data-ac6-zen');
  if (persist) ac6WriteStorage(AC6_ZEN_KEY, ac6ZenOn ? '1' : '0');
  const btn = $('#ac6-zen-btn');
  if (btn) {
    btn.classList.toggle('is-on', ac6ZenOn);
    btn.setAttribute('aria-pressed', ac6ZenOn ? 'true' : 'false');
    btn.title = ac6ZenOn ? '退出专注宽屏（Alt+Z）' : '进入专注宽屏（Alt+Z）';
  }
}

function ac6EnhanceTelemetryClicks() {
  const onebotEl = $('#onebot-label');
  for (const field of [onebotEl, $('#model-label')]) {
    if (!field || field.dataset.keyboardLink) continue;
    field.dataset.keyboardLink = '1';
    field.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        field.click();
      }
    });
  }
  if (onebotEl && !onebotEl.dataset.ac6Link) {
    onebotEl.dataset.ac6Link = '1';
    onebotEl.classList.add('ac6-telemetry-link');
    onebotEl.setAttribute('data-open-settings', 'onebot');
    onebotEl.setAttribute('role', 'button');
    onebotEl.setAttribute('tabindex', '0');
    onebotEl.title = '点击查看 OneBot 协议端设置';
  }
  const modelEl = $('#model-label');
  if (modelEl && !modelEl.dataset.ac6Link) {
    modelEl.dataset.ac6Link = '1';
    modelEl.classList.add('ac6-telemetry-link');
    modelEl.setAttribute('data-open-settings', 'api');
    modelEl.setAttribute('role', 'button');
    modelEl.setAttribute('tabindex', '0');
    modelEl.title = '点击切换主力模型与 API 配置';
  }
  const usageEl = $('#usage-label');
  if (usageEl && !usageEl.dataset.ac6Link) {
    usageEl.dataset.ac6Link = '1';
    usageEl.classList.add('ac6-telemetry-link');
    usageEl.setAttribute('role', 'button');
    usageEl.setAttribute('tabindex', '0');
    usageEl.title = '点击查看用量与花费明细';
    usageEl.addEventListener('click', () => switchTab('usage'));
    usageEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        switchTab('usage');
      }
    });
  }
}

function ac6EnsureTopbarExtras() {
  const topbar = $('#topbar');
  if (!topbar) return;

  let crumb = $('#ac6-pc-breadcrumb');
  if (!crumb) {
    crumb = document.createElement('div');
    crumb.id = 'ac6-pc-breadcrumb';
    crumb.className = 'ac6-pc-breadcrumb';
    topbar.insertBefore(crumb, topbar.firstChild);
  }

  let mobBtn = $('#ac6-mob-title-btn');
  if (!mobBtn) {
    mobBtn = document.createElement('button');
    mobBtn.id = 'ac6-mob-title-btn';
    mobBtn.type = 'button';
    mobBtn.className = 'ac6-mob-title-btn';
    mobBtn.setAttribute('aria-haspopup', 'dialog');
    mobBtn.setAttribute('aria-expanded', 'false');
    mobBtn.title = '查看实时连接状态与快捷开关';
    mobBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      ac6ToggleSheet('status');
    });
    crumb.insertAdjacentElement('afterend', mobBtn);
  }

  const actionsWrap = $('#aichan-topbar-actions');
  if (actionsWrap && !$('#ac6-zen-btn')) {
    const zenBtn = document.createElement('button');
    zenBtn.id = 'ac6-zen-btn';
    zenBtn.type = 'button';
    zenBtn.className = 'btn btn-small ac6-zen-btn';
    zenBtn.setAttribute('aria-pressed', ac6ZenOn ? 'true' : 'false');
    zenBtn.innerHTML = `<span class="ac6-zen-ico" aria-hidden="true">${iconSvg('sliders', { size: 13 })}</span><span>专注</span>`;
    zenBtn.addEventListener('click', () => ac6ApplyZen(!ac6ZenOn));
    actionsWrap.insertBefore(zenBtn, actionsWrap.firstChild);
    ac6ApplyZen(ac6ZenOn, false);
  }
}

function ac6SyncTopbar() {
  ac6EnsureTopbarExtras();
  ac6EnhanceTelemetryClicks();

  const meta = ac6ActiveTabMeta();
  const dotCls = ac6DotClass();

  const crumb = $('#ac6-pc-breadcrumb');
  if (crumb) {
    setHtmlIfChanged(crumb, `
      <span class="ac6-crumb-ico" aria-hidden="true">${iconSvg(meta.icon, { size: 15 })}</span>
      <strong class="ac6-crumb-title">${esc(meta.title)}</strong>
      ${meta.sub ? `<span class="ac6-crumb-sep" aria-hidden="true">·</span><span class="ac6-crumb-sub">${esc(meta.sub)}</span>` : ''}`);
  }

  const mobBtn = $('#ac6-mob-title-btn');
  if (mobBtn) {
    const activeView = document.querySelector('.view.active');
    const isDetail = Boolean(activeView && activeView.classList.contains('mobile-detail-open'));
    const detailTitle = isDetail && activeView ? (ac6DetailTitles.get(activeView.id) || '') : '';
    const displayTitle = detailTitle || meta.title;
    const isPaused = Boolean(state.paused || $('#pause-btn')?.classList.contains('is-paused'));
    setHtmlIfChanged(mobBtn, `
      <img class="ac6-mob-brand" src="/mark.svg" alt="" />
      <span class="ac6-mob-title-text">${esc(displayTitle)}</span>
      <span class="dot ${esc(dotCls)} ac6-mob-dot" aria-hidden="true"></span>
      ${isPaused ? '<span class="ac6-mob-pause-tag">暂停</span>' : ''}
      <span class="ac6-mob-caret" aria-hidden="true">▾</span>`);
    mobBtn.setAttribute('aria-expanded', ac6ActiveSheet === 'status' ? 'true' : 'false');
  }
}

function ac6EnsureBackdrop() {
  let bd = $('#ac6-sheet-backdrop');
  if (bd) return bd;
  bd = document.createElement('div');
  bd.id = 'ac6-sheet-backdrop';
  bd.className = 'ac6-sheet-backdrop hidden';
  bd.setAttribute('aria-hidden', 'true');
  bd.addEventListener('click', () => ac6CloseSheets());
  document.body.appendChild(bd);
  return bd;
}

function ac6EnsureBottomDock() {
  let dock = $('#ac6-bottom-dock');
  if (dock) return dock;
  dock = document.createElement('nav');
  dock.id = 'ac6-bottom-dock';
  dock.className = 'ac6-bottom-dock';
  dock.setAttribute('aria-label', '移动端主导航');
  document.body.appendChild(dock);

  dock.addEventListener('click', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    const btn = target?.closest('[data-ac6-dock]');
    if (!btn) return;
    const tabId = btn.dataset.ac6Dock || '';
    if (tabId === '__more__') {
      ac6ToggleSheet('nav');
      return;
    }
    ac6CloseSheets();
    const cur = ac6ActiveTabMeta().id;
    const item = AC6_DOCK_TABS.find((it) => it.id === tabId);
    if (item && item.match.includes(cur)) {
      const openView = document.querySelector('.view.active.mobile-detail-open');
      if (openView) {
        ac6ExitDetail(openView.id);
        return;
      }
    }
    switchTab(tabId);
  });
  return dock;
}

function ac6SyncBottomDock() {
  if (!document.body) return;
  const dock = ac6EnsureBottomDock();
  const activeTab = ac6ActiveTabMeta().id;
  const index = ac6ActiveSheet === 'nav' ? -1 : AC6_DOCK_TABS.findIndex(item => item.match.includes(activeTab));
  const activeIndex = index < 0 ? AC6_DOCK_TABS.length - 1 : index;
  // 轮询和焦点切换只移动滑块，保留触屏按下的按钮和读屏的焦点。
  if (!dock.childElementCount) {
    dock.innerHTML = AC6_DOCK_TABS.map(item => `<button type="button" class="ac6-dock-item" data-ac6-dock="${esc(item.id)}">
        <span class="ac6-dock-ico">${iconSvg(item.icon, { size: 20 })}</span><span class="ac6-dock-label">${esc(item.label)}</span></button>`).join('');
  }
  dock.dataset.selected = String(activeIndex);
  dock.querySelectorAll('[data-ac6-dock]').forEach((button, i) => {
    button.classList.toggle('is-on', i === activeIndex);
    button.setAttribute('aria-current', i === activeIndex ? 'page' : 'false');
    if (button.dataset.ac6Dock === '__more__') {
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-expanded', String(ac6ActiveSheet === 'nav'));
    }
  });
}

function ac6QuickControlsHtml() {
  const modeSel = $('#runtime-mode');
  const curMode = modeSel ? modeSel.value : 'active';
  const modeDisabled = Boolean(state.runtimeAction || !modeSel || modeSel.disabled);
  const activateDisabled = modeDisabled || !state.runtimeView?.version || state.runtimeView?.recovery;
  const pauseBtn = $('#pause-btn');
  const isPaused = Boolean(state.paused || pauseBtn?.classList.contains('is-paused') || pauseBtn?.textContent?.trim() === '恢复');
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';

  return `
    <div class="ac6-ctrl-strip">
      <div class="ac6-mode-pair" role="group" aria-label="运行模式">
        <button type="button" class="ac6-ctrl-pill${curMode === 'active' ? ' is-on' : ''}" data-ac6-mode="active" aria-pressed="${curMode === 'active'}"${activateDisabled ? ' disabled' : ''}>启用</button>
        <button type="button" class="ac6-ctrl-pill${curMode === 'observe' ? ' is-on' : ''}" data-ac6-mode="observe" aria-pressed="${curMode === 'observe'}"${modeDisabled ? ' disabled' : ''}>观察</button>
      </div>
      <button type="button" class="ac6-ctrl-pill${isPaused ? ' is-warn' : ''}" data-ac6-action="pause"${state.runtimeAction || pauseBtn?.disabled ? ' disabled' : ''}>${isPaused ? '恢复运行' : '暂停回复'}</button>
      <button type="button" class="ac6-ctrl-pill" data-ac6-action="theme">${isDark ? '切浅色' : '切深色'}</button>
    </div>`;
}

function ac6HandleQuickControlClick(target, ev = null) {
  const modeBtn = target?.closest('[data-ac6-mode]');
  if (modeBtn) {
    const sel = $('#runtime-mode');
    const nextVal = modeBtn.dataset.ac6Mode || '';
    if (!state.runtimeAction && !modeBtn.disabled && sel && !sel.disabled && nextVal && sel.value !== nextVal) {
      ac6CloseSheets();
      sel.value = nextVal;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    setTimeout(() => ac6SyncAll(), 80);
    return true;
  }
  const actBtn = target?.closest('[data-ac6-action]');
  if (actBtn) {
    const act = actBtn.dataset.ac6Action;
    if (act === 'pause') {
      if (ev?.detail > 1 || state.runtimeAction || actBtn.disabled || actBtn.classList.contains('is-warn') !== Boolean(state.paused)) return true;
      ac6CloseSheets();
      $('#pause-btn')?.click();
    } else if (act === 'theme') {
      cycleTheme({
        currentTarget: actBtn,
        clientX: ev?.clientX,
        clientY: ev?.clientY,
        detail: ev?.detail || 0
      });
    }
    setTimeout(() => ac6SyncAll(), 80);
    return true;
  }
  return false;
}

function ac6EnsureNavSheet() {
  let sheet = $('#ac6-nav-sheet');
  if (sheet) return sheet;
  sheet = document.createElement('section');
  sheet.id = 'ac6-nav-sheet';
  sheet.className = 'ac6-sheet hidden';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', '全部功能导航');
  bindSheetDrag(sheet, ac6CloseSheets);
  document.body.appendChild(sheet);

  sheet.addEventListener('click', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (ac6HandleQuickControlClick(target, ev)) return;
    const tile = target?.closest('[data-ac6-nav-tab]');
    if (tile) {
      const id = tile.dataset.ac6NavTab || '';
      ac6CloseSheets();
      if (id) switchTab(id);
      return;
    }
    if (target?.closest('[data-ac6-close-sheet]')) {
      ac6CloseSheets();
    }
  });
  return sheet;
}

function ac6RenderSheetContent(sheet, html) {
  const scroll = sheet.querySelector('.ac6-sheet-body')?.scrollTop || 0;
  const index = [...sheet.querySelectorAll('button')].indexOf(document.activeElement);
  if (!setHtmlIfChanged(sheet, html)) return;
  const body = sheet.querySelector('.ac6-sheet-body');
  if (body) body.scrollTop = scroll;
  if (index >= 0) sheet.querySelectorAll('button')[index]?.focus({ preventScroll: true });
}

function ac6RenderNavSheet() {
  const sheet = ac6EnsureNavSheet();
  const metaMap = ac6ReadTabsMeta();
  const activeTab = ac6ActiveTabMeta().id;
  const dotCls = ac6DotClass();
  const onebotText = $('#onebot-label')?.textContent?.trim() || '连接状态读取中';

  const used = new Set();
  const groupsHtml = AC6_NAV_GROUPS.map((grp) => {
    const cards = [];
    for (const id of grp.tabs) {
      const m = metaMap.get(id);
      if (!m || m.hidden) continue;
      used.add(id);
      cards.push(m);
    }
    if (!cards.length) return '';
    return `
      <div class="ac6-nav-group">
        <div class="ac6-nav-group-title">${esc(grp.title)}</div>
        <div class="ac6-nav-bento">
          ${cards.map((m) => `
            <button type="button" class="ac6-nav-tile${m.id === activeTab ? ' is-on' : ''}" data-ac6-nav-tab="${esc(m.id)}">
              <span class="ac6-nav-tile-ico">${iconSvg(m.icon, { size: 17 })}</span>
              <span class="ac6-nav-tile-copy">
                <strong>${esc(m.title)}</strong>
                <small>${esc(m.sub || '进入页面')}</small>
              </span>
            </button>`).join('')}
        </div>
      </div>`;
  }).join('');

  const extras = [...metaMap.values()].filter((m) => !m.hidden && !used.has(m.id));
  const extraHtml = extras.length ? `
    <div class="ac6-nav-group">
      <div class="ac6-nav-group-title">更多模块</div>
      <div class="ac6-nav-bento">
        ${extras.map((m) => `
          <button type="button" class="ac6-nav-tile${m.id === activeTab ? ' is-on' : ''}" data-ac6-nav-tab="${esc(m.id)}">
            <span class="ac6-nav-tile-ico">${iconSvg(m.icon, { size: 17 })}</span>
            <span class="ac6-nav-tile-copy"><strong>${esc(m.title)}</strong><small>${esc(m.sub || '进入页面')}</small></span>
          </button>`).join('')}
      </div>
    </div>` : '';

  ac6RenderSheetContent(sheet, `
    <div class="aichan-sheet-grabber" aria-hidden="true"><span></span></div>
    <div class="ac6-sheet-head">
      <div class="ac6-sheet-title-wrap">
        <strong>全部功能导航</strong>
        <small><span class="dot ${esc(dotCls)}"></span> ${esc(onebotText)}</small>
      </div>
      <button type="button" class="btn btn-small btn-quiet" data-ac6-close-sheet="1" aria-label="关闭抽屉">关闭</button>
    </div>
    ${ac6QuickControlsHtml()}
    <div class="ac6-sheet-body">${groupsHtml}${extraHtml}</div>`);
}

function ac6EnsureStatusSheet() {
  let sheet = $('#ac6-status-sheet');
  if (sheet) return sheet;
  sheet = document.createElement('section');
  sheet.id = 'ac6-status-sheet';
  sheet.className = 'ac6-sheet ac6-status-sheet hidden';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-label', '实时遥测与快捷控制');
  bindSheetDrag(sheet, ac6CloseSheets);
  document.body.appendChild(sheet);

  sheet.addEventListener('click', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (ac6HandleQuickControlClick(target, ev)) return;
    const tabJump = target?.closest('[data-ac6-jump-tab]');
    if (tabJump) {
      const id = tabJump.dataset.ac6JumpTab || '';
      ac6CloseSheets();
      if (id) switchTab(id);
      return;
    }
    if (target?.closest('[data-open-settings]') || target?.closest('[data-ac6-close-sheet]')) {
      ac6CloseSheets();
    }
  });
  return sheet;
}

function ac6RenderStatusSheet() {
  const sheet = ac6EnsureStatusSheet();
  const dotCls = ac6DotClass();
  const onebotText = $('#onebot-label')?.textContent?.trim() || 'OneBot 连接中…';
  const modelText = $('#model-label')?.textContent?.trim() || '模型：-';
  const usageText = $('#usage-label')?.textContent?.trim() || '今日：-';
  const searchText = $('#search-count-label')?.textContent?.trim() || '搜索：-';
  const versionText = $('#app-version')?.textContent?.trim() || '';

  ac6RenderSheetContent(sheet, `
    <div class="aichan-sheet-grabber" aria-hidden="true"><span></span></div>
    <div class="ac6-sheet-head">
      <div class="ac6-sheet-title-wrap">
        <strong>实时运行遥测</strong>
        ${versionText ? `<small>QQ Agent ${esc(versionText)}</small>` : '<small>控制台状态总览</small>'}
      </div>
      <button type="button" class="btn btn-small btn-quiet" data-ac6-close-sheet="1">关闭</button>
    </div>
    ${ac6QuickControlsHtml()}
    <div class="ac6-telemetry-cards">
      <button type="button" class="ac6-tele-row" data-open-settings="onebot">
        <span class="dot ${esc(dotCls)}"></span>
        <span class="ac6-tele-copy"><b>协议端状态</b><small>${esc(onebotText)}</small></span>
        <span class="ac6-tele-go">设置 →</span>
      </button>
      <button type="button" class="ac6-tele-row" data-open-settings="api">
        <span class="ac6-tele-ico">${iconSvg('sparkles', { size: 15 })}</span>
        <span class="ac6-tele-copy"><b>当前模型</b><small>${esc(modelText.replace(/^模型：/, ''))}</small></span>
        <span class="ac6-tele-go">切换 →</span>
      </button>
      ${(() => {
        const pt = state.status?.proTurbo;
        const q = pt?.quota;
        if (pt?.isAcp && !q?.available) {
          return `<button type="button" class="ac6-tele-row" data-ac6-jump-tab="usage">
            <span class="ac6-tele-ico">${iconSvg('sparkles', { size: 15 })}</span>
            <span class="ac6-tele-copy"><b>剩余额度</b><small>${esc(quotaSyncInfo(q).text)}</small></span>
            <span class="ac6-tele-go">查看 →</span>
          </button>`;
        }
        if (q?.available) {
          const g5 = q.gemini?.remainingPct != null ? `G4 5h ${q.gemini.remainingPct}%` : '';
          const gW = q.weekly?.gemini?.source === 'google_official' && q.weekly.gemini.remainingPct != null
            ? `G4周 ${q.weekly.gemini.remainingPct}%` : '';
          const cW = q.weekly?.claude?.remainingPct != null ? `C周 ${q.weekly.claude.remainingPct}%` : '';
          const hit = Number.isFinite(Number(state.status?.cacheHitRate)) ? `缓存 ${(Number(state.status.cacheHitRate) * 100).toFixed(0)}%` : '';
          const summary = [quotaSyncInfo(q).warning ? '额度待同步' : '', g5, gW, cW, hit].filter(Boolean).join(' · ') || usageText;
          return `<button type="button" class="ac6-tele-row" data-ac6-jump-tab="usage">
            <span class="ac6-tele-ico">${iconSvg('sparkles', { size: 15 })}</span>
            <span class="ac6-tele-copy"><b>双周期算力舱（5h × 7d）</b><small>${esc(summary)}</small></span>
            <span class="ac6-tele-go">算力舱 →</span>
          </button>`;
        }
        return `<button type="button" class="ac6-tele-row" data-ac6-jump-tab="usage">
          <span class="ac6-tele-ico">${iconSvg('coins', { size: 15 })}</span>
          <span class="ac6-tele-copy"><b>今日消耗与联网</b><small>${esc(usageText)} · ${esc(searchText)}</small></span>
          <span class="ac6-tele-go">明细 →</span>
        </button>`;
      })()}
    </div>`);
}

function ac6ToggleSheet(kind) {
  if (ac6ActiveSheet === kind) {
    ac6CloseSheets();
    return;
  }
  if (kind !== 'nav' && kind !== 'status') return;
  ac6CloseSheets();
  const nav = kind === 'nav';
  if (nav) ac6RenderNavSheet();
  else ac6RenderStatusSheet();
  const sheet = $(nav ? '#ac6-nav-sheet' : '#ac6-status-sheet');
  presentSurface(sheet, ac6CloseSheets, {
    mask: ac6EnsureBackdrop(),
    opener: $(nav ? '[data-ac6-dock="__more__"]' : '#ac6-mob-title-btn'),
    focus: sheet.querySelector('[data-ac6-close-sheet]')
  });
  ac6ActiveSheet = kind;
  ac6SyncTopbar();
  ac6SyncBottomDock();
}

function ac6CloseSheets() {
  if (!ac6ActiveSheet) return;
  dismissSurface($(ac6ActiveSheet === 'nav' ? '#ac6-nav-sheet' : '#ac6-status-sheet'));
  ac6ActiveSheet = '';
  ac6SyncTopbar();
  ac6SyncBottomDock();
}

function ac6ExtractItemTitle(el, fallback) {
  if (!el) return fallback;
  const preferred = el.querySelector('strong, .chat-name, .session-chat, .gm-name, .memory-name, b');
  const raw = (preferred?.textContent || el.textContent || '').replace(/\s+/g, ' ').trim();
  if (!raw) return fallback;
  return raw.slice(0, 26);
}

function ac6EnterDetail(viewId, title) {
  const view = document.getElementById(viewId);
  if (!view) return;
  const cleanTitle = String(title || '').trim();
  if (cleanTitle) ac6DetailTitles.set(viewId, cleanTitle);
  view.dataset.drill = 'in';
  view.classList.add('mobile-detail-open');
  const barTitle = view.querySelector(':scope > .ac6-detail-backbar .ac6-backbar-title');
  if (barTitle) barTitle.textContent = ac6DetailTitles.get(viewId) || '详情';
  const detail = view.querySelector(':scope > .detail-pane');
  if (detail) detail.scrollTop = 0;
  ac6SyncTopbar();
}

function ac6ExitDetail(viewId) {
  const view = document.getElementById(viewId);
  if (!view) return;
  view.dataset.drill = 'out';
  view.classList.remove('mobile-detail-open');
  ac6DetailTitles.delete(viewId);
  ac6SyncTopbar();
}

function ac6SetupDrillDowns() {
  for (const cfg of AC6_DRILL_VIEWS) {
    const view = document.getElementById(cfg.viewId);
    const listPane = document.getElementById(cfg.listId);
    if (!view || !listPane) continue;

    if (!view.querySelector(':scope > .ac6-detail-backbar')) {
      const bar = document.createElement('div');
      bar.className = 'ac6-detail-backbar';
      bar.innerHTML = `
        <button type="button" class="btn btn-small ac6-backbar-btn" aria-label="返回列表">← 返回列表</button>
        <span class="ac6-backbar-title">${esc(cfg.fallbackTitle)}</span>`;
      bar.querySelector('.ac6-backbar-btn')?.addEventListener('click', () => ac6ExitDetail(cfg.viewId));
      listPane.insertAdjacentElement('afterend', bar);
    }

    const bindList = (containerId) => {
      const container = document.getElementById(containerId);
      if (!container || container.dataset.ac6DrillBound) return;
      container.dataset.ac6DrillBound = '1';
      container.addEventListener('click', (ev) => {
        if (!ac6IsNarrow(760)) return;
        const target = ev.target instanceof Element ? ev.target : null;
        if (!target) return;
        if (target.closest('input, textarea, select, summary, .btn-danger')) return;
        const hit = target.closest(cfg.itemSel);
        if (!hit || !container.contains(hit)) return;
        const title = ac6ExtractItemTitle(hit, cfg.fallbackTitle);
        ac6EnterDetail(cfg.viewId, title);
      }, { capture: true }); // 行点击会同步重建列表，冒泡时原行已经离开容器。
    };

    bindList(cfg.itemsId);
    if (cfg.extraClickId) bindList(cfg.extraClickId);
  }
}

function ac6SetupPeerBars() {
  for (const cfg of AC6_PEER_BARS) {
    const listPane = document.getElementById(cfg.listId);
    if (!listPane || listPane.querySelector(':scope > .ac6-peer-switch')) continue;
    const bar = document.createElement('div');
    bar.className = 'ac6-peer-switch';
    bar.setAttribute('role', 'tablist');
    bar.innerHTML = cfg.items.map((it) => `
      <button type="button" class="ac6-peer-btn" data-ac6-peer-tab="${esc(it.tab)}" role="tab">${esc(it.label)}</button>`).join('');
    bar.addEventListener('click', (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      const btn = target?.closest('[data-ac6-peer-tab]');
      if (!btn) return;
      const next = btn.dataset.ac6PeerTab || '';
      if (next) switchTab(next);
    });
    const anchor = listPane.querySelector(cfg.afterSel);
    if (anchor) anchor.insertAdjacentElement('afterend', bar);
    else listPane.insertBefore(bar, listPane.firstChild);
  }
  ac6SyncPeerBars();
}

function ac6SyncPeerBars() {
  const activeTab = ac6ActiveTabMeta().id;
  document.querySelectorAll('.ac6-peer-btn[data-ac6-peer-tab]').forEach((btn) => {
    const on = btn.dataset.ac6PeerTab === activeTab;
    btn.classList.toggle('is-on', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function ac6SetupKeyboardGuard() {
  const isEditable = (el) => {
    if (!(el instanceof Element)) return false;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const t = String(el.getAttribute('type') || 'text').toLowerCase();
      return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color'].includes(t);
    }
    return false;
  };

  document.addEventListener('focusin', (ev) => {
    if (!ac6IsNarrow(900)) return;
    if (isEditable(ev.target)) {
      if (ac6KbdTimer) clearTimeout(ac6KbdTimer);
      document.documentElement.setAttribute('data-ac6-kbd', '1');
    }
  });

  document.addEventListener('focusout', () => {
    if (ac6KbdTimer) clearTimeout(ac6KbdTimer);
    ac6KbdTimer = setTimeout(() => {
      ac6KbdTimer = null;
      if (!isEditable(document.activeElement)) {
        document.documentElement.removeAttribute('data-ac6-kbd');
      }
    }, 120);
  });
}

function ac6SyncAll() {
  ac6SyncTopbar();
  ac6SyncBottomDock();
  ac6SyncPeerBars();
  if (ac6ActiveSheet === 'nav') ac6RenderNavSheet();
  else if (ac6ActiveSheet === 'status') ac6RenderStatusSheet();
}

function ac6ScheduleSync() {
  if (ac6SyncTimer) return;
  ac6SyncTimer = requestAnimationFrame(() => {
    ac6SyncTimer = null;
    ac6SyncAll();
  });
}

function ac6ObserveDom() {
  if (typeof MutationObserver === 'function') {
    const ob = new MutationObserver(ac6ScheduleSync);
    const watch = (el, opts) => { if (el) ob.observe(el, opts); };
    watch($('#tabs'), { attributes: true, subtree: true, attributeFilter: ['class'] });
    watch($('#topbar'), { childList: true });
    watch($('#onebot-dot'), { attributes: true, attributeFilter: ['class'] });
    watch($('#onebot-label'), { childList: true, characterData: true, subtree: true });
    watch($('#model-label'), { childList: true, characterData: true, subtree: true });
    watch($('#usage-label'), { childList: true, characterData: true, subtree: true });
    watch($('#search-count-label'), { childList: true, characterData: true, subtree: true });
    watch($('#pause-btn'), { attributes: true, childList: true, characterData: true, subtree: true });
    watch($('#runtime-mode'), { attributes: true });
  }

  document.addEventListener('qqa:aichan', () => ac6ScheduleSync());
  document.addEventListener('qqa:appearance', () => ac6ScheduleSync());

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !ev.isComposing && ac6ActiveSheet) {
      ac6CloseSheets();
      return;
    }
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && String(ev.key || '').toLowerCase() === 'z') {
      const active = document.activeElement;
      const inInput = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT');
      if (!inInput && !ac6IsNarrow(900)) {
        ev.preventDefault();
        ac6ApplyZen(!ac6ZenOn);
      }
    }
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && /^[1-5]$/.test(String(ev.key || ''))) {
      const active = document.activeElement;
      const inInput = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable);
      const modalOpen = Boolean(document.querySelector('dialog[open], .model-modal-overlay:not(.closing), #aichan-cmdk-modal:not(.hidden)'));
      if (!inInput && !modalOpen) {
        const AC6_ALT_TABS = ['overview', 'sessions', 'chats', 'people-memory', 'settings'];
        const targetTab = AC6_ALT_TABS[Number(ev.key) - 1];
        if (targetTab) {
          ev.preventDefault();
          switchTab(targetTab);
        }
      }
    }
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => {
      if (!ac6IsNarrow(900) && ac6ActiveSheet) ac6CloseSheets();
    }, { passive: true });
  }
}

function ac6InitAdaptiveShell() {
  ac6ZenOn = ac6ReadStorage(AC6_ZEN_KEY, '0') === '1';
  if (!ac6IsNarrow(900)) ac6ApplyZen(ac6ZenOn, false);
  ac6EnsureBackdrop();
  ac6SetupDrillDowns();
  ac6SetupPeerBars();
  ac6SetupKeyboardGuard();
  ac6SyncAll();
  ac6ObserveDom();
}

if (document.readyState === 'complete') ac6InitAdaptiveShell();
else document.addEventListener('DOMContentLoaded', ac6InitAdaptiveShell, { once: true });

export { ac6ApplyZen, ac6CloseSheets, ac6InitAdaptiveShell, ac6ToggleSheet };
