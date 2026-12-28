// 侧栏独占滑块节点、外观事件及上次滚入视野的分区。
import { $, esc } from '../core/dom.js';
import { positionNavPill } from '../core/nav-pill.js';

/** 设置分区搜索词：菜单标签之外，补上该分区里的常用说法。 */
const SECTION_SEARCH_TERMS = {
  persona: '人设 角色卡 语气 口吻 规则 附加规则',
  chat: '聊天 回复 主动 话题 拟人化 自然 活跃 安静 陪聊 预设 风格 延迟 状态 关系 表情 发送 节奏 数据 保留 冷场',
  messageTypes: '消息 类型 图片 视频 语音 合并转发',
  mute: '主动禁言 脾气 生气 禁言 自主 管理 处罚',
  allow: '白名单 群 私聊 屏蔽 黑名单',
  memory: '记忆 印象 交接 人物',
  api: '模型 API Key 温度 上下文 预算 提供商',
  search: '搜索 联网 Key',
  asr: '语音 转文字 识别 转写 回复 合成 tts fish audio 图片生成',
  'token-saver': 'Token 节省 上下文 预算',
  moments: '每日 动态 说说 日报 早报',
  'qzone-interactions': '动态 互动 点赞 评论 空间',
  reminders: '提醒 定时',
  groupGame: '群游戏 游戏 数字炸弹 狼人杀 卧底',
  'time-control': '时间 控制 时段 峰谷 活跃',
  experiments: '实验 功能 试点',
  platform: '平台 能力 权限 工具',
  mcp: 'MCP 工具 server 外部 协议',
  knowledge: '知识库 文档 FAQ 群规 检索',
  memes: '梗 黑话 外号 群梗库 梗百科',
  moderation: '群管理 禁言 踢人 撤回 管理员',
  onebot: 'OneBot 连接 协议 端 WS WebSocket',
  appearance: '外观 主题 字体 颜色',
  desktop: '系统 备份 更新 部署'
};

function paintSettingsSidebar({ state, onebotIssueText, selectSettingsSection }) {
  const s = state.status;
  const sidebar = $('#settings-sidebar');
  if (!sidebar) return;
  const menu = [
    ['对话与人格', [['persona', '人设'], ['chat', '聊天设置'], ['messageTypes', '消息类型'], ['mute', '主动禁言'], ['allow', '聊天白名单'], ['memory', '记忆']]],
    ['模型与服务', [['api', '模型 API'], ['search', '搜索服务'], ['asr', '语音识别与回复'], ['token-saver', 'Token 节省']]],
    ['自动行为', [['moments', '每日动态'], ['qzone-interactions', '动态互动'], ['reminders', '定时提醒'], ['life-feed', '见闻'], ['groupGame', '群游戏'], ['time-control', '时间控制'], ['experiments', '实验功能']]],
    ['平台', [['platform', '平台能力'], ['onebot', 'OneBot'], ['mcp', 'MCP'], ['knowledge', '知识库'], ['memes', '梗库'], ['moderation', '群管理']]],
    ['系统', [['appearance', '外观'], ['desktop', '系统']]]
  ];
  sidebar.innerHTML = `
    <div class="settings-runstate">
      <div class="rs-title">机器人运行状态</div>
      <div class="rs-row" ${s?.onebot?.connected ? '' : `title="${esc(onebotIssueText(s?.onebot) || '正在等待首次连接')}"`}><span class="dot ${s?.onebot?.connected ? 'dot-on' : 'dot-off'}"></span><span>${s?.onebot?.connected ? '运行中' : '未就绪'}</span></div>
      <div class="rs-row muted">${state.paused ? '已暂停' : (s?.orchestrator?.model ? `模型：${esc(s.orchestrator.model)}` : '模型：未设置')}</div>
    </div>
    <div class="settings-search">
      <input type="search" id="settings-search" placeholder="搜索设置…" aria-label="搜索设置" value="${esc(state.settingsQuery || '')}" />
    </div>
    <div class="settings-menu">
      ${menu.map(([group, items]) => `
        <div class="settings-menu-group">${esc(group)}</div>
        ${items.map(([id, label]) => {
          const on = state.settingsSection === id;
          // aria-current="page"：一组同类元素里只标一个"当前项"（Primer/MDN 的口径）
          return `<button class="settings-menu-item ${on ? 'active' : ''}" data-section="${id}"${on ? ' aria-current="page"' : ''}>${label}</button>`;
        }).join('')}
      `).join('')}
    </div>
    <div class="hint" id="settings-search-empty" hidden>没有匹配的设置</div>`;
  sidebar.querySelectorAll('.settings-menu-item').forEach((el) => {
    el.addEventListener('click', () => selectSettingsSection(el.dataset.section));
  });
  const search = $('#settings-search');
  if (search) {
    search.addEventListener('input', () => {
      state.settingsQuery = search.value.trim();
      filterSettingsMenu(state);
    });
  }
  filterSettingsMenu(state);
  syncMenuPill();
  // 窄屏（≤600px）的分区菜单是横排滚动条：重建 DOM 会把 scrollLeft 归零，
  // 刚点的分区被甩到屏幕外，看着像"没选中"。用 scrollWidth 判断是否横排可滚
  //（不能查 getComputedStyle：无 devDeps 的渲染测试环境里没有这个全局）。
  const menuEl = sidebar.querySelector('.settings-menu');
  const activeItem = menuEl?.querySelector('.settings-menu-item.active');
  if (menuEl && activeItem && menuEl.scrollWidth > menuEl.clientWidth + 1) {
    menuEl.scrollLeft = Math.max(0, activeItem.offsetLeft - (menuEl.clientWidth - activeItem.offsetWidth) / 2);
  }
  bindMenuPillResync();
  revealActiveMenuItem(state);
}

/** 侧栏菜单按关键词过滤；分组标题在没有可见子项时一起隐藏。 */
function filterSettingsMenu(state) {
  const menu = document.querySelector('#settings-sidebar .settings-menu');
  if (!menu) return;
  const query = String(state.settingsQuery || '').trim().toLowerCase();
  let visibleCount = 0;
  for (const item of menu.querySelectorAll('.settings-menu-item')) {
    const label = String(item.textContent || '').toLowerCase();
    const terms = String(SECTION_SEARCH_TERMS[item.dataset.section] || '').toLowerCase();
    const hit = !query || label.includes(query) || terms.includes(query);
    item.hidden = !hit;
    if (hit) visibleCount += 1;
  }
  const empty = document.querySelector('#settings-search-empty');
  if (empty) empty.hidden = !query || visibleCount > 0;
  for (const group of menu.querySelectorAll('.settings-menu-group')) {
    let node = group.nextElementSibling;
    let visible = false;
    while (node && !node.classList.contains('settings-menu-group')) {
      if (node.classList.contains('settings-menu-item') && !node.hidden) visible = true;
      node = node.nextElementSibling;
    }
    group.hidden = !visible;
  }
  syncMenuPill();
  const active = menu.querySelector('.settings-menu-item.active');
  const pill = menu.querySelector('.side-pill');
  if (pill) pill.hidden = Boolean(query) && Boolean(active?.hidden);
}

/**
 * 分区菜单的滑块。与主导航同一份实现（ui/core/nav-pill.js），这里多一步：把**上一个滑块节点**
 * 接回来 —— 这个菜单每次点击都会重建整块 DOM，节点若不回收，动画就变成"直接出现在终点"。
 */
let menuPill = null;
function syncMenuPill() {
  const menu = document.querySelector('#settings-sidebar .settings-menu');
  if (!menu) return;
  menuPill = positionNavPill(menu, {
    activeSelector: ':scope > .settings-menu-item.active',
    previous: menuPill
  });
}

/** 外观一变（换字体/密度 → 菜单行高变了）滑块要重新对位，与主导航同一口径。只注册一次。 */
let menuPillResyncBound = false;
function bindMenuPillResync() {
  if (menuPillResyncBound) return;
  menuPillResyncBound = true;
  document.addEventListener('qqa:appearance', () => {
    try { syncMenuPill(); } catch { /* 菜单不在这一页，忽略 */ }
  });
}

/**
 * 把当前分区带进视野，只滚这根侧栏自己（不动外面那层表单的滚动位置）。
 * 语义对齐 scrollIntoView({ block: 'nearest' })：只在跑出视野时滚、且滚最小距离 ——
 * 不给它加这一步时，点「外观」「系统」这种靠后的分区，高亮会落在折叠线以下，等于没有指示。
 * 只在"分区真的换了"时执行一次：否则每次保存/外观变更都会把用户手动滚到的位置拽回来。
 */
let revealedSection = null;
/** 进设置页时清掉"这个分区已经露过脸"的记忆：用户手动把菜单滚走、离开再回来时，
 *  当前项可能又跑到折叠线外了 —— 那种情况下应该再带一次进视野。 */
function clearMenuReveal() {
  revealedSection = null;
}
function revealActiveMenuItem(state) {
  const sec = state.settingsSection || 'api';
  if (sec === revealedSection) return;
  revealedSection = sec;
  const sidebar = $('#settings-sidebar');
  const item = sidebar?.querySelector('.settings-menu-item.active');
  if (!sidebar || !item) return;
  sidebar.scrollTop += revealDelta(sidebar.getBoundingClientRect(), item.getBoundingClientRect());
}

/**
 * "把 item 带进 box 的视野"要滚多少像素（0 ＝ 已经在视野里，正数往下滚、负数往上）。
 * 抽成纯函数是为了能测：happy-dom 没有布局引擎，只能用假几何喂它（见 test/console-side-nav）。
 * 语义与 scrollIntoView({ block: 'nearest' }) 一致：只在跑出视野时滚、且滚最小距离。
 */
function revealDelta(box, item, pad = 8) {
  if (item.top < box.top + pad) return -(box.top + pad - item.top);
  if (item.bottom > box.bottom - pad) return item.bottom - box.bottom + pad;
  return 0;
}

export { paintSettingsSidebar, clearMenuReveal };
