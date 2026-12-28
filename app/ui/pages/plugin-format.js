import { esc } from '../core/dom.js';
import { iconSvg } from '../core/icons.js';

const CAP_LABELS = {
  tools: '给模型加工具',
  observe: '看群消息',
  schedule: '定时跑任务',
  http: '联网（经宿主）',
  log: '写日志',
  storage: '存自己的状态',
  config: '读自己的配置',
  send: '代机器人发言',
  secrets: '保存凭据（加密）',
  approval: '高风险动作需批准',
  media: '下载与转码媒体',
  quota: '受每日配额限制',
  feed: '提供见闻候选'
};

// 权限的图标：与常量表同一套键，缺了就用中性图标兜底（新增能力时不至于渲染成空白）
const CAP_ICONS = {
  tools: 'sliders', observe: 'chat', schedule: 'clock', http: 'globe',
  log: 'file', storage: 'database', config: 'gear', send: 'zap',
  secrets: 'idcard', approval: 'shield', media: 'play', quota: 'gauge', feed: 'chat'
};

// 权限的"人话解释"：市场页面靠这一栏让使用者判断"要不要信它"。CAP_LABELS 是短词（卡面/台账用），
// CAP_DETAILS 是详情页里逐条展开说清楚"这条权限意味着什么"。
const CAP_DETAILS = {
  tools: '给模型加工具：模型可以在对话里调用它（只读调用，工具返回的内容会进模型上下文）',
  observe: '看群消息：它能读到群里别人发的消息内容（只读，改不了、也拦不住消息）',
  schedule: '定时跑任务：宿主按它声明的时间间隔叫它干活',
  http: '联网（经宿主）：它的网络请求走宿主这条路，内网地址会被拦、有体积与超时上限，且会留日志',
  log: '写日志：它能往控制台日志里写一行（带插件前缀，会脱敏）',
  storage: '存自己的状态：状态由宿主落盘到 plugin-data/<id>/，卸载不删；插件进程自己写不了文件',
  config: '读自己的配置：只能读 plugins.settings 里属于它自己那一段（密钥填那里，别写进代码）',
  send: '代机器人发言：它能以机器人的身份在群里说话（走发送队列：禁言预检、限频、白名单都在）',
  secrets: '保存凭据（加密）：Cookie/Token 用宿主密钥加密落盘；控制台只显示已配置/未配置，不回显明文',
  approval: '高风险动作需批准：点赞/评论这类写操作要先由管理员在插件详情里批准，过期或次数用完自动失效',
  media: '下载与转码媒体：下载与 ffmpeg 合流都由宿主执行（插件进程不能自己跑命令），有体积上限',
  quota: '受每日配额限制：宿主按插件+动作+当天计数，超过上限直接拒绝',
  feed: '提供见闻候选：把条目提交给生活层队列（不能调模型、不能直接发消息；机器人自己决定用不用）'
};

const STATE_LABELS = {
  running: '运行中',
  starting: '启动中',
  stopping: '停止中',
  stopped: '已停止',
  failed: '已停用（连续崩溃）',
  idle: '待命（按需启动）'
};

// 状态只分四档（跑着 / 待命 / 停了 / 崩了停用），别给每个英文状态各配一色 ——
// 用户读的是"它现在是不是在干活"，不是状态机的枚举名。这四档同时决定左侧状态轨的颜色。
const STATE_TONE = { running: 'running', starting: 'idle', idle: 'idle', stopping: 'off', stopped: 'off', failed: 'failed' };

/** 数字缩写（参照里的下载量都是 241M / 83.5k 这种写法）。 */
function fmtCount(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

/**
 * 相对时间（"3 周前"）：参照里的插件详情都是这么写的（Obsidian 的 Last updated 就是 "3 weeks ago"）。
 * 绝对日期留给需要核对的场合（指纹、装的时刻）；"多久没更新"这种判断用相对量更直接。
 */
function relativeTime(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  // 支持三种形状：YYYY-MM-DD（官方索引用的）、毫秒时间戳（install.installedAt）、
  // 以及第三方索引可能给的完整 ISO 时间。最后一种要单独认出来 —— 直接拼 `T00:00:00`
  // 会拼出一个非法日期，函数就退回原样显示，页面上就会顶着一串 `2026-10-15T10:00:00Z`。
  const iso = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text);
  const when = /^\d+$/.test(text) ? new Date(Number(text)) : new Date(iso ? text : `${text}T00:00:00`);
  if (Number.isNaN(when.getTime())) return text;
  const days = Math.floor((Date.now() - when.getTime()) / 86400000);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days < 7) return `${days} 天前`;
  if (days < 30) return `${Math.floor(days / 7)} 周前`;
  if (days < 365) return `${Math.floor(days / 30)} 个月前`;
  return `${Math.floor(days / 365)} 年前`;
}

// ⚠️ 用 Object.hasOwn 而不是 `CAP_LABELS[cap] || cap`：capabilities 是第三方可控的字符串数组，
// 传 "constructor"/"toString" 会命中原型链，界面上显示成 `function Object() { [native code] }`。
const capLabel = (cap) => (Object.hasOwn(CAP_LABELS, cap) ? CAP_LABELS[cap] : String(cap));
const pluginCapabilityText = (caps) => (Array.isArray(caps) && caps.length
  ? caps.map(capLabel).join(' · ')
  : '无');

/** 版本比较（只比主干三段，够用且不引依赖）。返回 a>b ? 1 : a<b ? -1 : 0。 */
function compareVersion(a, b) {
  // 剥掉前导 v（索引里的 version 不做 semver 校验，作者写 v1.2.0 很常见；不剥的话 Number('v1')||0 = 0，
  // 于是"索引里有新版本"永远判不出来）
  const parts = (value) => String(value || '').replace(/^[vV]/, '').split(/[-+]/)[0].split('.').map((n) => Number(n) || 0);
  const left = parts(a); const right = parts(b);
  for (let i = 0; i < 3; i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

/**
 * 装上时的来源记录（没有这份记录 = 手工拷进目录的，如实说）。
 * 机器事实（版本/指纹/时间）单独回传，由调用方排版 —— 第一版把它们用 ` · ` 拼成一串，
 * 读起来是一段难扫的灰字（也正是"模板味"最重的一处）。
 */
const sourceFacts = (install) => {
  if (!install) return { source: '手工放进插件目录的（没有来源记录）', version: '', sha: '', at: '' };
  const when = install.installedAt ? new Date(Number(install.installedAt)) : null;
  return {
    source: install.source || '来源不明',
    version: install.version || '',
    sha: install.sha256 || '',
    at: when && !Number.isNaN(when.getTime()) ? when.toLocaleString() : '',
    publisher: install.publisher || '',
    verified: install.signatureVerified === true
  };
};

/**
 * 按 id 生成一个**确定的色相**（0-359）。
 * 参照（Raycast 商店 / Obsidian 目录 / VS Code 市场）的网格之所以好看，一半功劳是"每个插件
 * 都有自己的彩色 logo" —— 一屏十几格是彩色的一片。索引里的条目既没有 logo 也没有截图，
 * 那就按 id 造一个：同一个插件每次、每台机器都是同一个颜色（简单哈希，不做随机）。
 */
const TILE_HUES = [
  205, // 蓝
  188, // 青
  163, // 青绿
  138, // 绿
  104, // 草绿
  68,  // 黄绿
  38,  // 橙
  14,  // 朱
  340, // 品红
  318, // 紫红
  288, // 紫
  255  // 蓝紫
];

/** 显示名：`name` 是可选字段（索引契约只强制 id/version/sha/地址）—— 缺了就用 id，
 *  否则卡片和详情会顶着一行空白（2026-10-17 用恶意/畸形索引压渲染时抓到）。 */
const itemName = (item) => String(item?.name || item?.id || '?');

function tileHue(seed) {
  const text = String(seed || '');
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) % 100000;
  }
  // 从**一组挑好的色相**里取，而不是直接 hash%360：直接取模会让几个 id 挤在同一段
  //（实测官方 8 个插件里有 5 个落在紫/橙两段，一屏看着像只有两种颜色）。
  // 这组按色相环均匀铺开，且在深蓝底上都够干净；同一个 id 仍然永远同一个颜色。
  return TILE_HUES[hash % TILE_HUES.length];
}

/**
 * 标识块：索引给了 http(s) 图标地址就用图，否则用**首字母排字**（mono）+ 按 id 生成的色相。
 * ⚠️ 图标地址是**第三方可控的字符串**：只接受 http(s)（服务端归一化也这么挡），并且不用它拼 HTML。
 */
function monoHtml(item, { lg = false, off = false } = {}) {
  const src = String(item?.icon || '');
  const label = String(item?.name || item?.id || '?').trim().slice(0, 1).toUpperCase() || '?';
  const cls = ['plugin-mono', lg ? 'lg' : '', off ? 'is-off' : ''].filter(Boolean).join(' ');
  // 色相挂在元素上（CSS 用 --tile-h 取），同一个 id 永远同一个颜色
  const hue = ` data-tile-hue="${tileHue(item?.id || item?.name)}"`;
  if (/^https?:\/\//i.test(src)) {
    // data-fallback 是"图挂了以后显示什么"：图标地址是第三方给的，404 / 被墙 / 不是图
    // 都很常见，那时浏览器会画一个碎图 —— 比没有图更难看（2026-10-17 压测时 20 个坏地址
    // 里有 7 个直接显示成碎图）。error 监听在 bindPluginsSection 里（error 不冒泡，要捕获阶段）。
    return `<span class="${cls}"${hue}><img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-fallback="${esc(label)}" /></span>`;
  }
  return `<span class="${cls}"${hue}>${esc(label)}</span>`;
}

/** 作者小头像位（Raycast 那一行是头像 + 数字）：真头像没有，用同名色相的小圆点。 */
function avatarHtml(name) {
  const label = String(name || '?').trim().slice(0, 1).toUpperCase() || '?';
  return `<span class="plugin-avatar" data-tile-hue="${tileHue(name)}" aria-hidden="true">${esc(label)}</span>`;
}

/**
 * 权限：写成一行**图标 + 词**（`title` 挂完整人话）。
 * 第一版每张卡挂三枚灰 chip，八张卡就是二十四枚同款药丸 —— 四件事（分类/标签/权限/状态）
 * 长得一模一样，扫不出重点。词的可读性不比 chip 差，视觉噪音少一个量级。
 */
function capWords(caps, { limit = 0 } = {}) {
  const list = Array.isArray(caps) ? caps.filter(Boolean) : [];
  if (!list.length) return '<span class="lead">没有额外权限</span>';
  const shown = limit > 0 ? list.slice(0, limit) : list;
  const rest = list.length - shown.length;
  return shown.map((cap) => `<span title="${esc(Object.hasOwn(CAP_DETAILS, cap) ? CAP_DETAILS[cap] : '')}">${
    iconSvg(Object.hasOwn(CAP_ICONS, cap) ? CAP_ICONS[cap] : 'chip', { size: 13 })} ${
    esc(capLabel(cap))}</span>`).join('')
    + (rest > 0 ? `<span>等 ${list.length} 项</span>` : '');
}

/** 状态词：一个点 + 一句人话。没跑起来的插件（未启用）也说清楚"为什么没跑"。 */
function stateText(item) {
  if (!item?.installed) return '';
  if (!item.enabled) return '<span class="plugin-state-text off"><i></i>未启用</span>';
  const state = item?.status?.state || '';
  const tone = STATE_TONE[state] || 'off';
  const label = state ? (STATE_LABELS[state] || state) : '待启动';
  return `<span class="plugin-state-text ${tone}"><i></i>${esc(label)}</span>`;
}

/** 状态 → 状态轨的类（挂在行/卡的根节点上，::before 读它上色） */
function stateClass(item) {
  if (item?.revoked) return 'plugin-state-failed';
  if (item?.deprecated) return 'plugin-state-deprecated';
  if (!item?.installed) return 'plugin-state-off';
  if (!item.enabled) return 'plugin-state-off';
  return `plugin-state-${STATE_TONE[item?.status?.state] || 'off'}`;
}

/**
 * 目录排序：最近更新 / 下载量 / 名字。缺字段的排在后面（不是排在最前，免得"没数据"抢眼）。
 */
function sortMarketList(list, mode) {
  const copy = [...list];
  if (mode === 'downloads') {
    return copy.sort((a, b) => (Number(b.downloads) || 0) - (Number(a.downloads) || 0)
      || String(a.name).localeCompare(String(b.name)));
  }
  if (mode === 'name') return copy.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  // 默认「最近更新」：updatedAt 是 YYYY-MM-DD 文本，直接字符串倒序即可
  return copy.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    || String(a.name).localeCompare(String(b.name)));
}

/** 权限逐条展开（详情页用）：图标 + 短词 + 人话解释。 */
function permissionListHtml(capabilities) {
  const caps = Array.isArray(capabilities) ? capabilities : [];
  if (!caps.length) return '<div class="hint">它没有声明任何权限。</div>';
  return `<div class="pd-caps">${caps.map((cap) => `
    <div class="pd-cap">
      <span class="pd-cap-ico">${iconSvg(Object.hasOwn(CAP_ICONS, cap) ? CAP_ICONS[cap] : 'chip', { size: 15 })}</span>
      <div>
        <div class="pd-cap-name">${esc(capLabel(cap))}</div>
        <div class="pd-cap-desc">${esc(Object.hasOwn(CAP_DETAILS, cap) ? CAP_DETAILS[cap] : '这个权限宿主不认识（可能是更新版的宿主加的）')}</div>
      </div>
    </div>`).join('')}</div>`;
}

export {
  pluginCapabilityText, compareVersion, relativeTime, avatarHtml, fmtCount,
  itemName, tileHue, monoHtml, permissionListHtml, sortMarketList,
  CAP_DETAILS, stateClass, sourceFacts, stateText, capWords
};
