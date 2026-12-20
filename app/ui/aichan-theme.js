// AI 娘星喵领航台主题系统（2026-12-09）：
//   ① 6 套 AI 娘一键主题预设（以 Gemini 星喵 / 哈基米娘为主角），复用 setAppearance + View Transitions 波纹；
//   ② 顶栏 AI 娘快速切换器 + Ctrl+K 快速跳转（Command Spotlight）；
//   ③ 总览页 AI 娘领航横幅 + 按模型自动匹配对应 AI 娘头像；
//   ④ 右下角实时情绪看板娘（在线微笑 / 点击轻笑 / 暂停鼓腮 / 离线委屈 / 自动避让设置页保存条）。
'use strict';

import { currentAppearance, cycleTheme, setAppearance, showSettingsSection, switchTab } from './app.js';
import { bindSheetDrag, dismissSurface, presentSurface } from './core/surfaces.js';
import { iconSvg } from './core/icons.js';
import { $, esc } from './core/dom.js';
import { state } from './core/state.js';
import { mountOverviewRefresh } from './pages/overview.js';

const STORAGE_KEY = 'qqa-aichan';
const STORAGE_DOCK = 'qqa-aichan-dock';

const AICHAN_ROSTER = [
  {
    id: 'gemini',
    name: 'Gemini 星喵',
    shortName: '星喵',
    role: '四角星猫耳 · 哈基米领航',
    badge: '主看板娘',
    avatar: '/assets/ai-chan/gemini-smile.png',
    swatch: '#087571',
    moods: {
      smile: '/assets/ai-chan/gemini-smile.png',
      wink: '/assets/ai-chan/gemini-wink.png',
      serious: '/assets/ai-chan/gemini-serious.png',
      pout: '/assets/ai-chan/gemini-pout.png',
      sad: '/assets/ai-chan/gemini-sad.png'
    },
    lightPatch: { accentPreset: 'lagoon', accent: '', scheme: 'default', glass: 'liquid' },
    darkPatch: { accentPreset: 'lagoon', accent: '', scheme: 'default', glass: 'liquid' },
    quotes: [
      '星芒校准完毕，今日也在乖乖线上值勤哦 ✦',
      '按 Ctrl+K 可以随时召唤我快速跳到任意页面',
      '点一下右上角的头像胶囊，可以随时换姐妹们来值班',
      '缓存命中稳稳的，今天也是聪明省流的一天 ✦'
    ]
  },
  {
    id: 'deepseek',
    name: 'DeepSeek 小肥鱼',
    shortName: '小肥鱼',
    role: '冬装鲸鱼女仆 · 冰海晴蓝',
    badge: '深海静谧',
    avatar: '/assets/ai-chan/deepseek-chibi.png',
    swatch: '#38bdf8',
    lightPatch: { accentPreset: 'sky', accent: '', scheme: 'nord', glass: 'liquid' },
    darkPatch: { accentPreset: 'sky', accent: '', scheme: 'nord', glass: 'liquid' },
    quotes: [
      '小肥鱼已就位，今天也把每一条消息整理得清清爽爽',
      '冬装模式启动，深海蓝配液态玻璃最耐看啦',
      '按 Ctrl+K 可以直达任何设置分区哦'
    ]
  },
  {
    id: 'claude',
    name: 'Claude 暖杏书姬',
    shortName: '书姬',
    role: '橘发持书 · 暖阳手稿',
    badge: '温柔书写',
    avatar: '/assets/ai-chan/claude-smile.png',
    swatch: '#d97757',
    lightPatch: { accentPreset: 'sunset', accent: '#d97757', scheme: 'default', glass: 'frost' },
    darkPatch: { accentPreset: 'sunset', accent: '#d97757', scheme: 'slate', glass: 'frost' },
    quotes: [
      '翻开今天的日志手稿，一切运转井井有条',
      '磨砂纸感配暖杏强调色，看久了眼睛也很舒服'
    ]
  },
  {
    id: 'gpt',
    name: 'GPT 星霜龙娘',
    shortName: '白龙娘',
    role: '银角冰纱 · 澄澈冰蓝',
    badge: '冰海优雅',
    avatar: '/assets/ai-chan/gpt-chibi.png',
    swatch: '#4c8dff',
    lightPatch: { accentPreset: 'indigo', accent: '', scheme: 'nord', glass: 'liquid' },
    darkPatch: { accentPreset: 'indigo', accent: '', scheme: 'slate', glass: 'liquid' },
    quotes: [
      '银白龙角校准中，所有模块状态清晰可见',
      '冰蓝与通透液态玻璃相配，清透又沉稳呢'
    ]
  },
  {
    id: 'kimi',
    name: 'Kimi 月夜长笛',
    shortName: 'Kimi',
    role: '月牙棱镜 · 星夜静思',
    badge: '长窗星海',
    avatar: '/assets/ai-chan/kimi-smile.png',
    swatch: '#4f8cff',
    lightPatch: { accentPreset: 'indigo', accent: '#4f8cff', scheme: 'default', glass: 'liquid' },
    darkPatch: { accentPreset: 'indigo', accent: '#4f8cff', scheme: 'rose', glass: 'liquid' },
    quotes: [
      '月光下的长上下文记忆全部安安稳稳收好啦',
      '听一段安静的笛声，看看今天的对话节奏吧'
    ]
  },
  {
    id: 'minimax',
    name: 'MiniMax 海螺导播',
    shortName: '海螺',
    role: '星野海螺 · 绯樱珊瑚',
    badge: '活力导播',
    avatar: '/assets/ai-chan/minimax-smile.png',
    swatch: '#f472b6',
    lightPatch: { accentPreset: 'rose', accent: '', scheme: 'default', glass: 'liquid' },
    darkPatch: { accentPreset: 'rose', accent: '', scheme: 'rose', glass: 'liquid' },
    quotes: [
      '3、2、1，导播台信号满格，随时准备开拍！',
      '绯樱粉调配液态玻璃，元气值直接拉满~'
    ]
  }
];

const MODEL_AVATARS = [
  { re: /gemini|hydrogen|neon|carbon|google/i, name: 'Gemini 星喵', avatar: '/assets/ai-chan/gemini-smile.png' },
  { re: /deepseek/i, name: 'DeepSeek 小肥鱼', avatar: '/assets/ai-chan/deepseek-chibi.png' },
  { re: /claude|anthropic/i, name: 'Claude 书姬', avatar: '/assets/ai-chan/claude-smile.png' },
  { re: /gpt|openai|o1|o3|o4/i, name: 'GPT 龙娘', avatar: '/assets/ai-chan/gpt-chibi.png' },
  { re: /kimi|moonshot/i, name: 'Kimi 月夜', avatar: '/assets/ai-chan/kimi-smile.png' },
  { re: /minimax|abab|hailuo/i, name: 'MiniMax 海螺', avatar: '/assets/ai-chan/minimax-smile.png' },
  { re: /grok|xai/i, name: 'Grok 娘', avatar: '/assets/ai-chan/grok-smile.png' },
  { re: /qwen|tongyi/i, name: '通义千问娘', avatar: '/assets/ai-chan/qwen-smile.png' },
  { re: /glm|zhipu|chatglm/i, name: '智谱狐娘', avatar: '/assets/ai-chan/glm-smile.png' }
];

const SETTINGS_SECTIONS = [
  { id: 'persona', label: '人设与角色卡', group: '对话与人格', keywords: '人设 角色卡 02 语气 规则' },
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
  { id: 'appearance', label: '外观与 AI 娘主题', group: '系统', keywords: '外观 主题 配色 玻璃 字体 ai娘 看板娘' },
  { id: 'desktop', label: '系统', group: '系统', keywords: '系统 刷新 端口' }
];

let activeId = 'gemini';
let dockMinimized = false;
let quoteIndex = 0;
let winkTimer = null;
let bounceTimer = null;
let popoverOpen = false;
let cmdkOpen = false;
let cmdkCursor = 0;
let cmdkFiltered = [];

function readStorage(key, fallback = '') {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(key) || fallback) : fallback;
  } catch {
    /* 隐私模式或无存储环境时安全退回默认值 */
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, String(value));
  } catch {
    /* 忽略存储配额或只读环境 */
  }
}

function getPersona(id = activeId) {
  return AICHAN_ROSTER.find((item) => item.id === id) || AICHAN_ROSTER[0];
}

function matchModelAiChan(modelName) {
  const name = String(modelName || '').trim();
  for (const entry of MODEL_AVATARS) {
    if (entry.re.test(name)) return entry;
  }
  const cur = getPersona();
  return { name: cur.name, avatar: cur.avatar };
}

function resolveMoodImage(persona) {
  if (!persona.moods) return persona.avatar;
  if (winkTimer) return persona.moods.wink;
  const dot = $('#onebot-dot');
  const pauseBtn = $('#pause-btn');
  const isOffline = Boolean(dot && dot.classList.contains('dot-off'));
  const isPaused = Boolean(state.paused || (pauseBtn && (pauseBtn.classList.contains('is-paused') || pauseBtn.textContent.trim() === '恢复')));
  if (isOffline) return persona.moods.sad;
  if (isPaused) return persona.moods.pout;
  const live = state.status?.orchestrator;
  const activeSessions = live?.running?.length || live?.activeSessions?.length ||
    (state.tab === 'sessions' && state.sessions.some(s => s?.status === 'running' || s?.status === 'waiting'));
  if (activeSessions) return persona.moods.serious;
  return persona.moods.smile;
}

function defaultDockMessage(persona) {
  const dot = $('#onebot-dot');
  const pauseBtn = $('#pause-btn');
  if (dot && dot.classList.contains('dot-off')) return 'OneBot 好像断开了，点总览看看连接状态吧';
  if (state.paused || (pauseBtn && (pauseBtn.classList.contains('is-paused') || pauseBtn.textContent.trim() === '恢复'))) {
    return '当前处于暂停休息中，点左下角随时恢复哦';
  }
  const pool = persona.quotes || [];
  return pool[quoteIndex % Math.max(1, pool.length)] || `${persona.name} 正在值勤中 ✦`;
}

function applyAiChanTheme(id, ev = null, { applyPalette = true } = {}) {
  const persona = getPersona(id);
  activeId = persona.id;
  quoteIndex = 0;
  writeStorage(STORAGE_KEY, persona.id);
  document.documentElement.setAttribute('data-aichan', persona.id);

  if (applyPalette) {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const patch = isDark ? persona.darkPatch : persona.lightPatch;
    setAppearance(patch, ev, { reveal: Boolean(ev) });
  }

  syncTopbarControls();
  syncMascotDock(`${persona.name} 报到！已切好专属星光主题 ✦`, true);
  syncOverviewHero();
  syncAppearanceShowcase();
  document.dispatchEvent(new CustomEvent('qqa:aichan', {
    detail: { id: persona.id, name: persona.name, shortName: persona.shortName, avatar: persona.avatar, swatch: persona.swatch }
  }));
}

function triggerWink(message) {
  const persona = getPersona();
  if (winkTimer) clearTimeout(winkTimer);
  winkTimer = setTimeout(() => {
    winkTimer = null;
    syncMascotDock();
    syncOverviewHero();
  }, 2600);
  syncMascotDock(message || defaultDockMessage(persona), true);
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
      <button type="button" class="btn btn-small aichan-switcher-btn" id="aichan-switcher-btn" aria-label="切换 AI 娘主题与看板娘" aria-haspopup="dialog" aria-expanded="false" title="切换 AI 娘主题与看板娘">
        <img class="aichan-chip-avatar" id="aichan-switcher-img" src="" alt="" />
        <span id="aichan-switcher-name"></span>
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
  const persona = getPersona();
  const img = $('#aichan-switcher-img');
  const label = $('#aichan-switcher-name');
  if (img && img.getAttribute('src') !== persona.avatar) img.setAttribute('src', persona.avatar);
  if (label) label.textContent = persona.shortName;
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
  pop.setAttribute('aria-label', 'AI 娘主题工坊');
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
    const dockToggle = target?.closest('#aichan-pop-dock-toggle');
    if (dockToggle) {
      dockMinimized = !dockMinimized;
      writeStorage(STORAGE_DOCK, dockMinimized ? 'min' : 'open');
      syncMascotDock();
      renderPopover();
      $('#aichan-pop-dock-toggle')?.focus({ preventScroll: true });
    }
    if (target?.closest('[data-open-settings], [data-theme-close]')) closePopover();
  });
  return pop;
}

function renderPopover() {
  const pop = ensurePopover();
  const cards = AICHAN_ROSTER.map((item) => {
    const on = item.id === activeId;
    return `
      <button type="button" class="aichan-pick-card${on ? ' is-on' : ''}" data-aichan-pick="${esc(item.id)}" aria-pressed="${on}">
        <span class="aichan-pick-portrait" data-persona-swatch="${esc(item.swatch)}">
          <img src="${esc(item.avatar)}" alt="${esc(item.name)}" loading="lazy" />
        </span>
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
        <strong>AI 娘主题工坊</strong>
        <span>选择配色和看板娘，即时预览</span>
      </div>
      <button type="button" class="icon-btn" aria-label="关闭主题工坊" data-theme-close>${iconSvg('close', { size: 17 })}</button>
    </div>
    <div class="aichan-pick-grid">${cards}</div>
    <div class="aichan-pop-foot">
      <button type="button" class="btn btn-small btn-quiet" id="aichan-pop-dock-toggle">${dockMinimized ? '展开角落立绘' : '收起角落立绘'}</button>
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

function ensureMascotDock() {
  let dock = $('#aichan-dock');
  if (dock) return dock;
  dock = document.createElement('aside');
  dock.id = 'aichan-dock';
  dock.className = 'aichan-dock';
  dock.setAttribute('aria-label', 'AI 娘值班助手');
  dock.innerHTML = `
    <div class="aichan-bubble" id="aichan-bubble" role="status" aria-live="polite"></div>
    <div class="aichan-figure-wrap">
      <button type="button" class="aichan-dock-close" id="aichan-dock-toggle" title="收起 / 展开看板娘" aria-label="收起或展开看板娘">–</button>
      <button type="button" class="aichan-figure-btn" id="aichan-figure-btn" title="点点我和我打招呼">
        <img id="aichan-figure-img" src="" alt="AI 娘看板娘" />
        <span class="aichan-figure-tag" id="aichan-figure-tag"></span>
      </button>
    </div>`;
  document.body.appendChild(dock);

  $('#aichan-dock-toggle')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    dockMinimized = !dockMinimized;
    writeStorage(STORAGE_DOCK, dockMinimized ? 'min' : 'open');
    syncMascotDock();
  });

  $('#aichan-figure-btn')?.addEventListener('click', () => {
    if (dockMinimized) {
      dockMinimized = false;
      writeStorage(STORAGE_DOCK, 'open');
      syncMascotDock();
      return;
    }
    const persona = getPersona();
    quoteIndex = (quoteIndex + 1) % Math.max(1, (persona.quotes || []).length);
    triggerWink(defaultDockMessage(persona));
  });
  return dock;
}

function syncMascotDock(customText = '', bounce = false) {
  if (!document.body) return;
  const dock = ensureMascotDock();
  const persona = getPersona();
  const img = $('#aichan-figure-img');
  const tag = $('#aichan-figure-tag');
  const bubble = $('#aichan-bubble');
  const toggle = $('#aichan-dock-toggle');

  const nextSrc = resolveMoodImage(persona);
  if (img && img.getAttribute('src') !== nextSrc) img.setAttribute('src', nextSrc);
  if (tag && tag.textContent !== persona.shortName) tag.textContent = persona.shortName;
  if (bubble) {
    const message = customText || defaultDockMessage(persona);
    if (bubble.textContent !== message) bubble.textContent = message;
    bubble.classList.toggle('is-shown', Boolean(customText || winkTimer));
  }
  dock.classList.toggle('is-minimized', dockMinimized);
  const inSettings = Boolean($('#view-settings')?.classList.contains('active'));
  dock.classList.toggle('above-savebar', inSettings);
  if (toggle) {
    toggle.textContent = dockMinimized ? '✦' : '–';
    toggle.title = dockMinimized ? '展开看板娘' : '收起看板娘';
  }
  if (bounce && !dockMinimized) {
    dock.classList.remove('is-bouncing');
    if (bounceTimer) clearTimeout(bounceTimer);
    bounceTimer = setTimeout(() => {
      dock.classList.add('is-bouncing');
      bounceTimer = setTimeout(() => dock.classList.remove('is-bouncing'), 520);
    }, 10);
  }
}

function syncOverviewHero() {
  const box = $('#overview-page');
  if (!box || !box.dataset.ready) return;
  const head = box.querySelector('.pane-head');
  if (!head) return;

  const persona = getPersona();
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
        return;
      }
      if (target?.closest('[data-hero-poke]')) {
        const cur = getPersona();
        quoteIndex = (quoteIndex + 1) % Math.max(1, (cur.quotes || []).length);
        triggerWink(defaultDockMessage(cur));
        syncOverviewHero();
      }
    });
  }

  // 状态与表情会独立刷新，保留按钮、焦点和已入场的背景。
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
        <span class="hero-separator" aria-hidden="true"></span>
        <span data-hero-name></span>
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
    </div>
    <button type="button" class="aichan-hero-art" data-hero-poke="1">
      <span class="aichan-hero-aura"></span>
      <img class="aichan-hero-portrait" alt="" />
    </button>`;
  mountOverviewRefresh(head, hero);
  const label = (selector, text, title = false) => {
    const node = hero.querySelector(selector);
    if (node.textContent !== text) node.textContent = text;
    if (title && node.title !== text) node.title = text;
  };
  label('[data-hero-connection]', paused ? '暂停中' : connected ? 'OneBot 已连接' : 'OneBot 未连接');
  label('[data-hero-name]', persona.shortName + '值班');
  label('.aichan-hero-title', statusLine, true);
  label('.aichan-hero-model span', modelText || '尚未选择模型', true);
  const art = hero.querySelector('[data-hero-poke]');
  if (art.dataset.persona !== persona.id) {
    art.dataset.persona = persona.id;
    art.title = `和${persona.shortName}打招呼`;
    art.setAttribute('aria-label', `和${persona.name}互动`);
    art.querySelector('.aichan-hero-aura').dataset.personaSwatch = persona.swatch;
  }
  const portrait = art.querySelector('img');
  const nextSrc = resolveMoodImage(persona);
  if (portrait.getAttribute('src') !== nextSrc) portrait.setAttribute('src', nextSrc);
}

function syncAppearanceShowcase() {
  const anchor = $('#settings-appearance');
  if (!anchor) return;
  const host = anchor.closest('.settings-card') || anchor.parentElement;
  if (!host) return;
  let card = $('#aichan-appearance-card');
  if (!card) {
    card = document.createElement('div');
    card.id = 'aichan-appearance-card';
    card.className = 'opt-card aichan-opt-card';
    const firstCard = host.querySelector('.opt-card');
    if (firstCard) firstCard.insertAdjacentElement('beforebegin', card);
    else host.appendChild(card);
    card.addEventListener('click', (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      const pickBtn = target?.closest('[data-aichan-pick]');
      if (pickBtn) {
        applyAiChanTheme(pickBtn.dataset.aichanPick, ev, { applyPalette: true });
      }
    });
    card.addEventListener('change', (ev) => {
      const target = ev.target instanceof Element ? ev.target : null;
      if (target && target.id === 'aichan-opt-dock') {
        dockMinimized = !target.checked;
        writeStorage(STORAGE_DOCK, dockMinimized ? 'min' : 'open');
        syncMascotDock();
      }
    });
  }

  const tiles = AICHAN_ROSTER.map((item) => {
    const on = item.id === activeId;
    return `
      <button type="button" class="aichan-stage-tile${on ? ' is-on' : ''}" data-aichan-pick="${esc(item.id)}" aria-pressed="${on}">
        <span class="aichan-stage-img" data-persona-swatch="${esc(item.swatch)}">
          <img src="${esc(item.avatar)}" alt="${esc(item.name)}" loading="lazy" />
        </span>
        <span class="aichan-stage-name">${esc(item.name)}</span>
        <span class="aichan-stage-role">${esc(item.badge)}</span>
      </button>`;
  }).join('');

  card.innerHTML = `
    <div class="opt-head"><span class="aichan-star-glyph" aria-hidden="true">✦</span><h4>AI 娘主题工坊</h4></div>
    <p class="opt-desc">一键切换不同 AI 娘的专属主题色调、玻璃材质与值班看板娘（切换自带点击处扩散波纹，点底部「保存设置」即可同步至服务器）。</p>
    <div class="aichan-stage-grid">${tiles}</div>
    <div class="opt-row">
      <div class="opt-row-main">
        <div class="opt-row-title">右下角情绪看板娘</div>
        <div class="opt-row-sub">实时根据连接、暂停与保存反馈切换表情，自动避让底部保存按钮。</div>
      </div>
      <div class="opt-row-ctrl"><input type="checkbox" id="aichan-opt-dock" ${dockMinimized ? '' : 'checked'} /></div>
    </div>`;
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
  for (const persona of AICHAN_ROSTER) {
    items.push({
      kind: 'AI娘',
      title: `切换主题：${persona.name}`,
      sub: persona.role,
      search: `ai娘 主题 ${persona.name} ${persona.shortName} ${persona.role} ${persona.id}`.toLowerCase(),
      run: (ev) => applyAiChanTheme(persona.id, ev, { applyPalette: true })
    });
  }
  items.push({
    kind: '快捷',
    title: '切换浅色 / 深色主题',
    sub: '循环切换当前明暗外观',
    search: '主题 暗色 浅色 dark light theme 切换',
    run: () => $('#theme-btn')?.click()
  });
  items.push({
    kind: '快捷',
    title: dockMinimized ? '展开角落看板娘' : '收起角落看板娘',
    sub: '切换右下角 AI 娘立绘显示',
    search: '看板娘 立绘 隐藏 展开 dock mascot',
    run: () => {
      dockMinimized = !dockMinimized;
      writeStorage(STORAGE_DOCK, dockMinimized ? 'min' : 'open');
      syncMascotDock();
    }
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
        <img class="aichan-cmdk-avatar" id="aichan-cmdk-avatar" src="" alt="" />
        <input type="search" id="aichan-cmdk-input" role="combobox" aria-label="搜索页面、设置和主题" aria-autocomplete="list" aria-controls="aichan-cmdk-list" aria-expanded="true" placeholder="搜索页面、设置和主题" autocomplete="off" />
        <button type="button" class="cmdk-close" aria-label="关闭快捷搜索"><kbd>Esc</kbd><span>取消</span></button>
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
  cmdkFiltered = query ? all.filter(it => it.search.includes(query)) : all;
  list.scrollTop = 0;
  if (cmdkCursor >= cmdkFiltered.length) cmdkCursor = 0;
  if (!cmdkFiltered.length) {
    $('#aichan-cmdk-input')?.removeAttribute('aria-activedescendant');
    list.innerHTML = '<div class="aichan-cmdk-empty">没有找到匹配的页面或设置，试试换个关键词~</div>';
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
  const av = $('#aichan-cmdk-avatar');
  if (av) av.setAttribute('src', getPersona().avatar);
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
      syncMascotDock();
      syncOverviewHero();
      syncAppearanceShowcase();
    });
  };

  const watch = (el, opts) => {
    if (!el) return;
    const ob = new MutationObserver(schedule);
    ob.observe(el, opts);
  };
  watch($('#overview-page'), { childList: true });
  watch($('#settings-form'), { childList: true });
  watch($('#view-settings'), { attributes: true, attributeFilter: ['class'] });
  watch($('#onebot-dot'), { attributes: true, attributeFilter: ['class'] });
  watch($('#model-label'), { childList: true });
  watch($('#onebot-label'), { childList: true, characterData: true, subtree: true });
  watch($('#runtime-mode'), { attributes: true });
  watch($('#pause-btn'), { attributes: true, childList: true, characterData: true, attributeFilter: ['class'] });

  document.addEventListener('qqa:appearance', () => {
    syncTopbarControls();
    syncMascotDock();
    syncOverviewHero();
    syncAppearanceShowcase();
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
  const saved = readStorage(STORAGE_KEY, 'gemini');
  activeId = getPersona(saved).id;
  dockMinimized = readStorage(STORAGE_DOCK, 'open') === 'min';
  document.documentElement.setAttribute('data-aichan', activeId);

  syncTopbarControls();
  syncMascotDock();
  syncOverviewHero();
  syncAppearanceShowcase();
  observeConsoleDom();

  const cur = getPersona(activeId);
  document.dispatchEvent(new CustomEvent('qqa:aichan', {
    detail: { id: cur.id, name: cur.name, shortName: cur.shortName, avatar: cur.avatar, swatch: cur.swatch }
  }));

  if (typeof currentAppearance === 'function') currentAppearance();
}

if (document.readyState === 'complete') initAiChanTheme();
else document.addEventListener('DOMContentLoaded', initAiChanTheme, { once: true });

export { AICHAN_ROSTER, applyAiChanTheme, getPersona, initAiChanTheme, matchModelAiChan };
