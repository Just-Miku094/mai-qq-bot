// 控制台主题配色、顶栏明暗快切、总览状态横幅与 Ctrl+K 快捷指令台（2026-12-20 纯净无立绘版）。
'use strict';

import { currentAppearance, cycleTheme, setAppearance, showSettingsSection, switchTab } from './app.js';
import { getPourSoundPrefs, previewPourSound, setPourSoundPrefs } from './core/theme-transition.js';
import { bindSheetDrag, dismissSurface, presentSurface } from './core/surfaces.js';
import { iconSvg } from './core/icons.js';
import { $, esc } from './core/dom.js';
import { state } from './core/state.js';
import { mountOverviewRefresh } from './pages/overview.js';

const STORAGE_KEY = 'qqa-palette-preset';

const PALETTE_PRESETS = [
  {
    id: 'lagoon',
    name: '湖青琉璃',
    shortName: '配色',
    role: '浅瓷青白 · 深海青液态玻璃',
    badge: '默认清透',
    swatch: '#087571',
    lightPatch: { accentPreset: 'lagoon', accent: '', scheme: 'default', glass: 'liquid' },
    darkPatch: { accentPreset: 'lagoon', accent: '', scheme: 'default', glass: 'liquid' }
  },
  {
    id: 'sky',
    name: '冰海晴蓝',
    shortName: '配色',
    role: '北欧极地 · 澄澈液态玻璃',
    badge: '冷调清透',
    swatch: '#38bdf8',
    lightPatch: { accentPreset: 'sky', accent: '', scheme: 'nord', glass: 'liquid' },
    darkPatch: { accentPreset: 'sky', accent: '', scheme: 'nord', glass: 'liquid' }
  },
  {
    id: 'sunset',
    name: '暖杏晨光',
    shortName: '配色',
    role: '柔和磨砂 · 暖阳纸感',
    badge: '温润护眼',
    swatch: '#d97757',
    lightPatch: { accentPreset: 'sunset', accent: '#d97757', scheme: 'default', glass: 'frost' },
    darkPatch: { accentPreset: 'sunset', accent: '#d97757', scheme: 'slate', glass: 'frost' }
  },
  {
    id: 'indigo',
    name: '澄澈靛蓝',
    shortName: '配色',
    role: '极地冷白 · 石板夜色',
    badge: '沉稳专注',
    swatch: '#4c8dff',
    lightPatch: { accentPreset: 'indigo', accent: '', scheme: 'nord', glass: 'liquid' },
    darkPatch: { accentPreset: 'indigo', accent: '', scheme: 'slate', glass: 'liquid' }
  },
  {
    id: 'emerald',
    name: '青林翡翠',
    shortName: '配色',
    role: '清透翠绿 · 墨绿夜林',
    badge: '自然静谧',
    swatch: '#2fd07a',
    lightPatch: { accentPreset: 'emerald', accent: '', scheme: 'forest', glass: 'liquid' },
    darkPatch: { accentPreset: 'emerald', accent: '', scheme: 'forest', glass: 'liquid' }
  },
  {
    id: 'rose',
    name: '绯樱珊瑚',
    shortName: '配色',
    role: '轻柔暖粉 · 夜樱深色',
    badge: '明快微暖',
    swatch: '#f472b6',
    lightPatch: { accentPreset: 'rose', accent: '', scheme: 'default', glass: 'liquid' },
    darkPatch: { accentPreset: 'rose', accent: '', scheme: 'rose', glass: 'liquid' }
  }
];

const SETTINGS_SECTIONS = [
  { id: 'persona', label: '人设与角色卡', group: '对话与人格', keywords: '人设 角色卡 语气 规则' },
  { id: 'chat', label: '聊天设置', group: '对话与人格', keywords: '聊天 回复 主动 拟人化 活跃 表情 节奏' },
  { id: 'messageTypes', label: '消息类型', group: '对话与人格', keywords: '图片 视频 合并转发' },
  { id: 'mute', label: '主动禁言', group: '对话与人格', keywords: '禁言 免打扰' },
  { id: 'allow', label: '聊天白名单', group: '对话与人格', keywords: '白名单 群聊 私聊' },
  { id: 'memory', label: '记忆设置', group: '对话与人格', keywords: '记忆 整理 印象 handoff' },
  { id: 'api', label: '模型 API 与 ACP', group: '模型与服务', keywords: 'api acp maibot agy 模型 密钥' },
  { id: 'search', label: '搜索服务', group: '模型与服务', keywords: '搜索 联网 梗查询' },
  { id: 'asr', label: '语音回复', group: '模型与服务', keywords: 'tts fish audio 合成 发语音 音色', anchor: 'settings-tts' },
  { id: 'asr', label: '语音转文字', group: '模型与服务', keywords: 'asr 语音识别 听写', anchor: 'settings-asr' },
  { id: 'asr', label: '图片生成', group: '模型与服务', keywords: '生图 绘图', anchor: 'settings-imagegen' },
  { id: 'token-saver', label: 'Token 节省', group: '模型与服务', keywords: 'token 压缩 省流 缓存' },
  { id: 'moments', label: '每日动态', group: '自动行为', keywords: '说说 空间 动态' },
  { id: 'qzone-interactions', label: '动态互动', group: '自动行为', keywords: '点赞 评论 好友动态' },
  { id: 'reminders', label: '定时提醒', group: '自动行为', keywords: '提醒 闹钟 定时' },
  { id: 'life-feed', label: '见闻', group: '自动行为', keywords: '见闻 分享 新闻' },
  { id: 'groupGame', label: '群游戏', group: '自动行为', keywords: '游戏 群游' },
  { id: 'time-control', label: '时间控制', group: '自动行为', keywords: '时段 作息 夜间' },
  { id: 'experiments', label: '实验功能', group: '自动行为', keywords: '实验 心流 黑话 学习 核验' },
  { id: 'platform', label: '平台能力', group: '平台', keywords: '平台 宿主机 插件限制' },
  { id: 'onebot', label: 'OneBot 协议端', group: '平台', keywords: 'onebot snowluma napcat websocket' },
  { id: 'mcp', label: 'MCP 扩展', group: '平台', keywords: 'mcp 工具 server' },
  { id: 'knowledge', label: '知识库', group: '平台', keywords: '知识库 文档 rag' },
  { id: 'memes', label: '群梗库', group: '平台', keywords: '梗库 玩梗 词条' },
  { id: 'moderation', label: '群管理', group: '平台', keywords: '撤回 踢人 群管' },
  { id: 'appearance', label: '外观与液态玻璃', group: '系统', keywords: '外观 主题 配色 玻璃 磨砂 字体 明暗' },
  { id: 'desktop', label: '系统', group: '系统', keywords: '系统 刷新 端口' }
];

let activeId = 'lagoon';
let popoverOpen = false;
let cmdkOpen = false;
let cmdkCursor = 0;
let cmdkFiltered = [];

function readStorage(key, fallback = '') {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(key) || fallback) : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, String(value));
  } catch {
    /* 忽略只读环境 */
  }
}

function getPersona(id = activeId) {
  return PALETTE_PRESETS.find((item) => item.id === id) || PALETTE_PRESETS[0];
}

function matchModelAiChan() {
  return { name: '', avatar: '' };
}

function applyAiChanTheme(id, ev = null, { applyPalette = true } = {}) {
  const preset = getPersona(id);
  activeId = preset.id;
  writeStorage(STORAGE_KEY, preset.id);

  if (applyPalette) {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const patch = isDark ? preset.darkPatch : preset.lightPatch;
    setAppearance(patch, ev, { reveal: Boolean(ev) });
  }

  syncTopbarControls();
  syncOverviewHero();
  document.dispatchEvent(new CustomEvent('qqa:aichan', {
    detail: { id: preset.id, name: preset.name, shortName: preset.shortName, avatar: '', swatch: preset.swatch }
  }));
}

function syncTopbarControls() {
  const topbar = $('#topbar');
  if (!topbar) return;
  let wrap = $('#aichan-topbar-actions');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'aichan-topbar-actions';
    wrap.className = 'aichan-topbar-actions';
    wrap.innerHTML = `
      <button type="button" class="btn btn-small aichan-daynight-btn" id="aichan-daynight-btn" title="切换至黑夜模式" aria-label="切换至黑夜模式" aria-pressed="false">
        ${iconSvg('moon', { size: 16 })}
      </button>
      <button type="button" class="btn btn-small aichan-cmdk-btn" id="aichan-cmdk-btn" title="快速跳转页面与设置（Ctrl+K）" aria-label="快速跳转">
        ${iconSvg('search', { size: 16 })}
        <span class="aichan-cmdk-label">快速跳转</span>
        <kbd>Ctrl K</kbd>
      </button>
      <button type="button" class="btn btn-small aichan-switcher-btn" id="aichan-switcher-btn" aria-label="快速切换主题配色" aria-haspopup="dialog" aria-expanded="false" title="快速切换主题配色">
        ${iconSvg('palette', { size: 16 })}
        <span id="aichan-switcher-name">配色</span>
      </button>`;
    topbar.appendChild(wrap);
    $('#aichan-daynight-btn')?.addEventListener('click', (ev) => cycleTheme(ev));
    $('#aichan-cmdk-btn')?.addEventListener('click', () => openCmdk());
    $('#aichan-switcher-btn')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      togglePopover();
    });
  }
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const dnBtn = $('#aichan-daynight-btn');
  if (dnBtn) {
    const tip = isDark ? '切换至白天模式' : '切换至黑夜模式';
    if (dnBtn.dataset.mode !== (isDark ? 'dark' : 'light')) {
      dnBtn.innerHTML = iconSvg(isDark ? 'sun' : 'moon', { size: 16 });
      dnBtn.dataset.mode = isDark ? 'dark' : 'light';
    }
    dnBtn.title = tip;
    dnBtn.setAttribute('aria-label', tip);
    dnBtn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
  }
}

function ensurePopoverBackdrop() {
  let bd = $('#aichan-popover-backdrop');
  if (bd) return bd;
  bd = document.createElement('div');
  bd.id = 'aichan-popover-backdrop';
  bd.className = 'aichan-sheet-backdrop hidden';
  bd.setAttribute('aria-hidden', 'true');
  bd.addEventListener('click', () => closePopover());
  document.body.appendChild(bd);
  return bd;
}

function ensurePopover() {
  ensurePopoverBackdrop();
  let pop = $('#aichan-popover');
  if (pop) return pop;
  pop = document.createElement('div');
  pop.id = 'aichan-popover';
  pop.className = 'aichan-popover hidden';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', '快速主题配色');
  document.body.appendChild(pop);
  bindSheetDrag(pop, closePopover);
  pop.addEventListener('click', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    const card = target?.closest('[data-aichan-pick]');
    if (card) {
      applyAiChanTheme(card.dataset.aichanPick, ev, { applyPalette: true });
      closePopover();
      return;
    }
    if (target?.closest('#aichan-pour-sound-btn')) {
      const cur = getPourSoundPrefs();
      const next = setPourSoundPrefs({ enabled: !cur.enabled });
      if (next.enabled) previewPourSound(document.documentElement.getAttribute('data-theme') === 'dark');
      renderPopover();
      return;
    }
    if (target?.closest('[data-open-settings], [data-theme-close]')) closePopover();
  });
  return pop;
}

function renderPopover() {
  const pop = ensurePopover();
  const cards = PALETTE_PRESETS.map((item) => {
    const on = item.id === activeId;
    return `
      <button type="button" class="aichan-pick-card${on ? ' is-on' : ''}" data-aichan-pick="${esc(item.id)}" aria-pressed="${on}">
        <span class="aichan-swatch-dot" data-paint="${esc(item.swatch)}" aria-hidden="true"></span>
        <span class="aichan-pick-meta">
          <strong>${esc(item.name)}</strong>
          <small>${esc(item.role)}</small>
        </span>
      </button>`;
  }).join('');
  pop.innerHTML = `
    <div class="aichan-sheet-grabber" aria-hidden="true"><span></span></div>
    <div class="aichan-pop-head">
      <div>
        <strong>快速主题配色</strong>
        <span>切换强调色与玻璃材质，即时生效</span>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭配色面板" data-theme-close>${iconSvg('close', { size: 17 })}</button>
    </div>
    <div class="aichan-pick-grid">${cards}</div>
    <div class="aichan-pop-foot">
      <button type="button" class="btn btn-small${getPourSoundPrefs().enabled ? ' is-on' : ''}" id="aichan-pour-sound-btn" aria-pressed="${getPourSoundPrefs().enabled}">${iconSvg('volume', { size: 15 })}<span>倒水音效：${getPourSoundPrefs().enabled ? '开' : '关'}</span></button>
      <button type="button" class="btn btn-small" data-open-settings="appearance">更多外观设置</button>
    </div>`;
}

function togglePopover() {
  if (popoverOpen) closePopover();
  else openPopover();
}

function openPopover() {
  renderPopover();
  const pop = ensurePopover();
  const bd = ensurePopoverBackdrop();
  presentSurface(pop, closePopover, { mask: bd, focus: pop.querySelector('.is-on') });
  popoverOpen = true;
  $('#aichan-switcher-btn')?.setAttribute('aria-expanded', 'true');
}

function closePopover() {
  dismissSurface($('#aichan-popover'));
  popoverOpen = false;
  $('#aichan-switcher-btn')?.setAttribute('aria-expanded', 'false');
}

function syncOverviewHero() {
  const box = $('#overview-page');
  if (!box || !box.dataset.ready) return;
  const head = box.querySelector('.pane-head');
  if (!head) return;

  const modelText = state.status?.orchestrator?.model || $('#model-label')?.textContent?.replace(/^模型：/, '') || '';
  const paused = Boolean(state.paused);
  const connected = Boolean(state.status?.onebot?.connected ?? $('#onebot-dot')?.classList.contains('dot-on'));
  const observing = state.status?.orchestrator?.mode === 'observe';
  const name = String(state.status?.onebot?.self?.nickname || '').trim();
  const statusLine = paused ? '已暂停回复' : !connected ? '正在等待连接'
    : observing ? '正在观察消息' : (name ? `${name} 在线` : '机器人在线');
  const mode = paused ? 'paused' : connected ? 'online' : 'offline';
  let hero = box.querySelector('.aichan-hero');
  if (!hero) {
    hero = document.createElement('section');
    hero.className = 'aichan-hero';
    head.insertAdjacentElement('afterend', hero);
    hero.addEventListener('click', (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      const tabBtn = target?.closest('[data-hero-tab]');
      if (tabBtn) {
        switchTab(tabBtn.dataset.heroTab);
        return;
      }
      if (target?.closest('[data-hero-switch-theme]')) {
        ev.stopPropagation();
        openPopover();
      }
    });
  }

  hero.dataset.connection = mode;
  if (!hero.firstElementChild) hero.innerHTML = `
    <div class="horizon" aria-hidden="true">
      <span class="horizon-sky"></span>
      <span class="horizon-orbit"></span>
      <span class="horizon-star"></span>
    </div>
    <div class="aichan-hero-main">
      <div class="aichan-hero-kicker">
        <span class="hero-signal"></span>
        <span data-hero-connection></span>
        <span class="hero-refresh"></span>
      </div>
      <h3 class="aichan-hero-title"></h3>
      <div class="aichan-hero-model">
        ${iconSvg('cpu', { size: 15 })}<span></span>
      </div>
      <div class="btn-cluster aichan-hero-actions">
        <button type="button" class="btn btn-primary" data-hero-tab="sessions">${iconSvg('chat', { size: 16 })}查看会话</button>
        <button type="button" class="btn" data-hero-tab="people-memory">${iconSvg('users', { size: 16 })}人物记忆</button>
        <button type="button" class="btn" data-open-settings="persona">${iconSvg('sliders', { size: 16 })}调整人设</button>
        <button type="button" class="btn" data-hero-switch-theme="1" title="切换主题" aria-label="切换主题">${iconSvg('palette', { size: 17 })}<span>切换主题</span></button>
      </div>
    </div>`;
  mountOverviewRefresh(head, hero);
  const label = (selector, text, title = false) => {
    const node = hero.querySelector(selector);
    if (!node) return;
    if (node.textContent !== text) node.textContent = text;
    if (title && node.title !== text) node.title = text;
  };
  label('[data-hero-connection]', paused ? '暂停中' : connected ? 'OneBot 已连接' : 'OneBot 未连接');
  label('.aichan-hero-title', statusLine, true);
  label('.aichan-hero-model span', modelText || '尚未选择模型', true);
}

function buildCmdkItems() {
  const items = [];
  const tabs = document.querySelectorAll('#tabs > .tab:not(.hidden)');
  tabs.forEach((tab) => {
    const id = tab.dataset.tab || '';
    const title = tab.querySelector('.tab-label b')?.textContent?.trim() || id;
    const sub = tab.querySelector('.tab-label i')?.textContent?.trim() || '主页面';
    items.push({
      kind: '页面',
      title,
      sub,
      search: `${title} ${sub} ${id}`.toLowerCase(),
      run: () => switchTab(id)
    });
  });
  for (const sec of SETTINGS_SECTIONS) {
    items.push({
      kind: '设置',
      title: `设置 · ${sec.label}`,
      sub: sec.group,
      search: `${sec.label} ${sec.group} ${sec.keywords} ${sec.id}`.toLowerCase(),
      run: () => showSettingsSection(sec.id, sec.anchor)
    });
  }
  for (const preset of PALETTE_PRESETS) {
    items.push({
      kind: '配色',
      title: `切换配色：${preset.name}`,
      sub: preset.role,
      search: `配色 主题 ${preset.name} ${preset.role} ${preset.id}`.toLowerCase(),
      run: (ev) => applyAiChanTheme(preset.id, ev, { applyPalette: true })
    });
  }
  items.push({
    kind: '快捷',
    title: '切换白天 / 黑夜模式',
    sub: '流体水波切换当前明暗外观',
    search: '主题 暗色 浅色 白天 黑夜 dark light theme 切换',
    run: (ev) => cycleTheme(ev)
  });
  return items;
}

function ensureCmdkModal() {
  let modal = $('#aichan-cmdk-modal');
  if (modal) return modal;
  modal = document.createElement('div');
  modal.id = 'aichan-cmdk-modal';
  modal.className = 'aichan-cmdk-overlay hidden';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', '快速跳转与指令台');
  modal.innerHTML = `
    <div class="aichan-cmdk-panel">
      <div class="aichan-cmdk-head">
        <span class="aichan-cmdk-ico" aria-hidden="true">${iconSvg('search', { size: 17 })}</span>
        <input type="search" id="aichan-cmdk-input" role="combobox" aria-label="搜索页面、设置和主题" aria-autocomplete="list" aria-controls="aichan-cmdk-list" aria-expanded="true" placeholder="搜索页面、设置和主题" autocomplete="off" />
        <button type="button" class="icon-btn cmdk-close" aria-label="关闭搜索">${iconSvg('close', { size: 17 })}</button>
      </div>
      <div class="aichan-cmdk-list" id="aichan-cmdk-list" role="listbox"></div>
      <div class="aichan-cmdk-foot">
        <span>↑↓ 选择</span><span>Enter 跳转</span><span>Esc 关闭</span>
      </div>
    </div>`;
  document.body.appendChild(modal);

  modal.addEventListener('click', (ev) => {
    if (ev.target === modal || ev.target.closest?.('.cmdk-close')) {
      closeCmdk();
      return;
    }
    const target = ev.target instanceof Element ? ev.target : null;
    const row = target?.closest('[data-cmdk-idx]');
    if (row) {
      const idx = Number(row.dataset.cmdkIdx);
      const picked = cmdkFiltered[idx];
      closeCmdk();
      if (picked) picked.run(ev);
    }
  });

  $('#aichan-cmdk-input')?.addEventListener('input', () => {
    cmdkCursor = 0;
    renderCmdkList();
  });

  $('#aichan-cmdk-input')?.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      moveCmdkCursor(1);
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      moveCmdkCursor(-1);
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      const picked = cmdkFiltered[cmdkCursor];
      if (!picked) return;
      closeCmdk();
      picked.run(ev);
    }
  });
  return modal;
}

function moveCmdkCursor(step) {
  if (!cmdkFiltered.length) return;
  const old = $('#aichan-cmdk-list .is-active');
  old?.classList.remove('is-active');
  old?.setAttribute('aria-selected', 'false');
  cmdkCursor = (cmdkCursor + step + cmdkFiltered.length) % cmdkFiltered.length;
  const next = $('#ac-option-' + cmdkCursor);
  if (!next) return;
  next.classList.add('is-active');
  next.setAttribute('aria-selected', 'true');
  $('#aichan-cmdk-input')?.setAttribute('aria-activedescendant', next.id);
  next.scrollIntoView?.({ block: 'nearest' });
}

function renderCmdkList() {
  const list = $('#aichan-cmdk-list');
  if (!list) return;
  const query = String($('#aichan-cmdk-input')?.value || '').trim().toLowerCase();
  const all = buildCmdkItems();
  cmdkFiltered = query ? all.filter((it) => it.search.includes(query)) : all;
  list.scrollTop = 0;
  if (cmdkCursor >= cmdkFiltered.length) cmdkCursor = 0;
  if (!cmdkFiltered.length) {
    $('#aichan-cmdk-input')?.removeAttribute('aria-activedescendant');
    list.innerHTML = '<div class="aichan-cmdk-empty">没有找到匹配的页面或设置，试试换个关键词</div>';
    return;
  }
  $('#aichan-cmdk-input')?.setAttribute('aria-activedescendant', 'ac-option-' + cmdkCursor);
  list.innerHTML = cmdkFiltered.map((it, idx) => `
    <button type="button" id="ac-option-${idx}" tabindex="-1" class="aichan-cmdk-item${idx === cmdkCursor ? ' is-active' : ''}" data-cmdk-idx="${idx}" role="option" aria-selected="${idx === cmdkCursor}">
      <span class="aichan-cmdk-kind">${esc(it.kind)}</span>
      <span class="aichan-cmdk-copy"><strong>${esc(it.title)}</strong><small>${esc(it.sub)}</small></span>
    </button>`).join('');
}

function openCmdk() {
  closePopover();
  const modal = ensureCmdkModal();
  const input = $('#aichan-cmdk-input');
  if (input) input.value = '';
  cmdkCursor = 0;
  renderCmdkList();
  presentSurface(modal, closeCmdk, { focus: input });
  cmdkOpen = true;
}

function closeCmdk() {
  dismissSurface($('#aichan-cmdk-modal'));
  cmdkOpen = false;
}

function observeConsoleDom() {
  if (typeof MutationObserver !== 'function') return;
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      syncOverviewHero();
    });
  };

  const watch = (el, opts) => {
    if (!el) return;
    const ob = new MutationObserver(schedule);
    ob.observe(el, opts);
  };
  watch($('#overview-page'), { childList: true });
  watch($('#onebot-dot'), { attributes: true, attributeFilter: ['class'] });
  watch($('#model-label'), { childList: true });
  watch($('#onebot-label'), { childList: true, characterData: true, subtree: true });
  watch($('#runtime-mode'), { attributes: true });
  watch($('#pause-btn'), { attributes: true, childList: true, characterData: true, attributeFilter: ['class'] });

  document.addEventListener('qqa:appearance', () => {
    syncTopbarControls();
    syncOverviewHero();
  });

  document.addEventListener('click', (ev) => {
    if (!popoverOpen) return;
    const target = ev.target instanceof Element ? ev.target : null;
    if (target && (target.closest('#aichan-popover') || target.closest('#aichan-switcher-btn'))) return;
    closePopover();
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if ((ev.ctrlKey || ev.metaKey) && String(ev.key || '').toLowerCase() === 'k') {
      ev.preventDefault();
      if (cmdkOpen) closeCmdk();
      else if (!document.querySelector('dialog[open], .model-modal-overlay:not(.closing)')) openCmdk();
    } else if (ev.key === 'Escape') {
      if (cmdkOpen) closeCmdk();
      else if (popoverOpen) closePopover();
    }
  });
}

function migrateLegacyPurpleOnce() {
  if (readStorage('qqa-pal-v65', '')) return;
  writeStorage('qqa-pal-v65', '1');
  try {
    const raw = localStorage.getItem('qqa-appearance');
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved && (saved.accentPreset === 'violet' || saved.accentPreset === 'iris') && !saved.accent) {
      setAppearance({ accentPreset: 'lagoon', accent: '', glass: 'liquid' });
    }
  } catch { /* 忽略 */ }
}

function initAiChanTheme() {
  migrateLegacyPurpleOnce();
  const saved = readStorage(STORAGE_KEY, 'lagoon');
  activeId = getPersona(saved).id;

  syncTopbarControls();
  syncOverviewHero();
  observeConsoleDom();

  if (typeof currentAppearance === 'function') currentAppearance();
}

if (document.readyState === 'complete') initAiChanTheme();
else document.addEventListener('DOMContentLoaded', initAiChanTheme, { once: true });

export { PALETTE_PRESETS as AICHAN_ROSTER, applyAiChanTheme, getPersona, initAiChanTheme, matchModelAiChan };
