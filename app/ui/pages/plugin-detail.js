import {
  compareVersion, avatarHtml, fmtCount, relativeTime, itemName,
  tileHue, monoHtml, permissionListHtml
} from './plugin-format.js';
import { esc } from '../core/dom.js';
import { iconSvg } from '../core/icons.js';
import { formatMinimalMarkdown } from '../core/format.js';
import { hasPluginSettings } from './plugin-settings.js';
import { skippedLine } from './plugin-sources.js';

// README 是作者写的 markdown：与 Release 说明共用同一条"先整体转义、再换少量样式"的通路
//（见 ui/core/format.js 的 formatMinimalMarkdown）—— 不自己再写一份渲染器。

/**
 * 详情页。版式照参照（VS Code 市场的"色带 Hero + 面包屑 + 正文/侧栏两栏"、Obsidian 的
 * "元信息侧栏 + 相关插件"）：
 *
 *   ← 返回目录 / 插件 / 天气                     ← 面包屑（知道自己在哪）
 *   ┌────┐ 天气 v1.0.0            [安装] [启用]  ← Hero 色带：大图标 + 大名字 + 主动作
 *   │ 天 │ 作者 · ⤓41 次下载 · 4.7KB · 更新于昨天 ← 一行统计（值走 mono）
 *   └────┘ 一句话说明…
 *   ─────────────────────────────────────────
 *   它能做什么（README：真标题层级 + 真链接）    │ 分类 / 标签
 *   它要哪些权限（逐条人话）                     │ 资源（源码/更新日志/完整说明）
 *                                               │ 作者
 *                                               │ 出处与内容指纹（小字，不抢眼）
 *   相关插件…
 */
function renderPluginDetail(item, installed, skipped, lastIndex) {
  const own = (installed?.plugins || []).find((row) => row.id === item.id);
  const installedVersion = own?.manifest?.version || own?.install?.version || '';
  // 与台账同一口径：目录里有更新版**且本机装得下**才给升级按钮（否则点了必然 409）
  const canUpgrade = own?.installed && item.compatible !== false && installedVersion
    && compareVersion(item.version, installedVersion) > 0;
  const actions = [];
  // 撤回与"装没装"是两条线（撤回名单来自索引，装机状态在本机）：**已装 + 被撤回**是真实存在的
  // 组合 —— 那时说"不能安装"是错的，该说的是"它在你机器上，但不会被加载"（与台账同一口径）。
  if (item.revoked && !own?.installed) {
    actions.push('<span class="plugin-state-text failed"><i></i>已被撤回，不能安装</span>');
  } else if (item.revoked) {
    actions.push('<span class="plugin-state-text failed"><i></i>已安装，但已被撤回：不会被加载</span>');
  } else if (!own?.installed) {
    actions.push(item.compatible === false
      ? `<span class="plugin-state-text off"><i></i>本机装不了：${esc(item.reason)}</span>`
      : `<button class="btn btn-primary" data-plugin-action="install" data-plugin-id="${esc(item.id)}">安装</button>`);
  } else if (canUpgrade) {
    actions.push(`<button class="btn btn-primary" data-plugin-action="upgrade" data-plugin-id="${esc(item.id)}">升级到 v${esc(item.version)}</button>`);
  } else if (item.localOnly) {
    actions.push(`<span class="plugin-state-text off"><i></i>已安装 v${esc(installedVersion)}（索引里没有这个插件）</span>`);
  } else if (compareVersion(item.version, installedVersion) < 0) {
    // 本地装的比目录里新：这不是"就是目录版"，说清楚（升级按钮也不该出现）
    actions.push(`<span class="plugin-state-text off"><i></i>已安装 v${esc(installedVersion)}（比目录里的 v${esc(item.version)} 还新）</span>`);
  } else {
    // 同理：状态轨之外不用绿色（"已安装"是事实，不是"活着"）
    actions.push(`<span class="plugin-state-text off"><i></i>已安装（当前就是目录里的版本）</span>`);
  }
  // 被撤回的插件不给启停/回退：启停请求会被接受（写进 enabledIds），但注册表永不加载它 ——
  // 那个按钮等于在说谎。卸载例外（撤回的插件正该被清掉）。
  if (own?.installed && !item.revoked) {
    actions.push(`<button class="btn btn-small" data-plugin-action="${own.enabled ? 'disable' : 'enable'}" data-plugin-id="${esc(item.id)}">${own.enabled ? '停用' : '启用'}</button>`);
    if (Array.isArray(own.backups) && own.backups.length) {
      actions.push(`<button class="btn btn-small" data-plugin-action="rollback" data-plugin-id="${esc(item.id)}">回退到上一版</button>`);
    }
  }
  if (own?.installed && item.revoked) {
    actions.push(`<button class="btn btn-small" data-plugin-action="uninstall" data-plugin-id="${esc(item.id)}">卸载</button>`);
  }
  // 外链一律先过 `^https?://`：这些字符串来自**第三方索引**（plugins.indexUrls 可挂别人的索引），
  // 而 esc() 只挡标签、不挡 scheme —— `javascript:` 会被原样做成可点的 <a>，那是在持有控制台
  // 令牌的页面上执行别人给的脚本。挡不住的宁可不出链接（信息少一点，门必须关）
  const linkOf = (url, label) => (/^https?:\/\//i.test(String(url || '').trim())
    ? `<a href="${esc(String(url).trim())}" target="_blank" rel="noopener noreferrer">${label}</a>` : '');
  const links = [
    linkOf(item.homepage, '源码 / 主页'),
    linkOf(item.changelogUrl, '更新日志'),
    linkOf(item.readmeUrl, '完整说明')
  ].filter(Boolean).join('');
  // Hero 那一行统计：作者（带头像）· 下载量 · 体积 · 更新时间（相对）· 兼容 · 来源。
  // 值走 mono、单位与词走普通字 —— 参照里这一行就是"粗体名字下面一行小字"。
  const stats = [
    item.author ? `<span class="pb-item">${avatarHtml(item.author)}${esc(item.author)}</span>` : '',
    Number(item.downloads) > 0 ? `<span class="pb-item">${iconSvg('download', { size: 13 })}${fmtCount(item.downloads)} 次下载</span>` : '',
    item.size ? `<span class="pb-item">${(item.size / 1024).toFixed(1)} KB</span>` : '',
    item.updatedAt ? `<span class="pb-item">${iconSvg('clock', { size: 13 })}更新于 ${esc(relativeTime(item.updatedAt))}</span>` : '',
    item.minVersion ? `<span class="pb-item">要求宿主 ≥ ${esc(item.minVersion)}</span>` : '',
    `<span class="pb-item">${item.signature ? '已签名（安装时验签）' : '未签名'}</span>`,
    item.source ? `<span class="pb-item">来自 ${esc(item.source)}</span>` : ''
  ].filter(Boolean).join('');
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const homeHost = (() => {
    try { return new URL(String(item.homepage || '')).host.replace(/^www\./, ''); } catch { return ''; }
  })();
  const authorSub = (item.publisher && item.publisher !== item.author)
    ? `发布者 ${item.publisher}`
    : (homeHost || item.source || '来自索引');
  // 被撤回/弃用的原因：贴在 Hero 下面（这是最该被看到的一句）
  const flags = [
    item.revoked ? `<div class="plugin-warn bad">已被撤回：${esc(item.revoked)}</div>` : '',
    item.deprecated ? `<div class="plugin-warn">已弃用：${esc(item.deprecated)}</div>` : ''
  ].filter(Boolean).join('');
  // 相关插件：同分类或同标签的其他条目（最多 3 条）。参照里的详情页底部都有这一节 ——
  // 它是这个页面唯一"逛"的地方，而逛的成本只有一次数组过滤。
  const related = (lastIndex?.plugins || [])
    .filter((other) => other.id !== item.id && !other.revoked)
    .map((other) => ({
      item: other,
      score: (other.category && other.category === item.category ? 2 : 0)
        + (Array.isArray(other.tags) ? other.tags.filter((tag) => tags.includes(tag)).length : 0)
    }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  const readme = String(item.readme || '').trim();
  // 与 icon 同一套：只收 http(s)。服务端归一化已经过滤过，但这是第三方字段，客户端也自己关门
  const screenshots = (Array.isArray(item.screenshots) ? item.screenshots : [])
    .filter((url) => /^https?:\/\//i.test(String(url || '')));
  return `
    <div class="plugin-detail">
      <nav class="plugin-crumbs" aria-label="位置">
        <button type="button" class="plugin-crumb-back" data-plugin-close="1">← 返回目录</button>
        <span class="plugin-crumb-sep">/</span><span class="plugin-crumb">插件</span>
        <span class="plugin-crumb-sep">/</span><span class="plugin-crumb is-cur">${esc(itemName(item))}</span>
      </nav>

      <header class="plugin-hero" data-tile-hue="${tileHue(item.id || item.name)}">
        ${monoHtml(item, { lg: true, off: Boolean(item.revoked) })}
        <div class="plugin-hero-main">
          <div class="plugin-hero-title">
            <h3 class="plugin-detail-name">${esc(itemName(item))}</h3>
            <span class="plugin-ver">v${esc(item.version)}</span>
            ${item.category ? `<span class="plugin-tag">${esc(item.category)}</span>` : ''}
          </div>
          <div class="plugin-hero-stats">${stats}</div>
          <p class="plugin-hero-desc">${esc(item.description)}</p>
        </div>
        <div class="plugin-detail-actions">${actions.join('')}</div>
      </header>
      ${flags ? `<div class="plugin-hero-flags">${flags}</div>` : ''}

      <div class="plugin-detail-grid">
        <div class="plugin-detail-main">
          <div class="pd-block">
            <h4 class="pd-block-title">它能做什么</h4>
            <div class="pd-readme">${readme
    ? formatMinimalMarkdown(readme, { rich: true })
    : esc(item.description || '（这个插件没写说明）')}</div>
            ${screenshots.length ? `<div class="pd-shots">${screenshots.map((url) => `<img src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`).join('')}</div>` : ''}
          </div>
          ${hasPluginSettings(own) ? `<div class="pd-block plugin-settings-block" data-pd-settings="${esc(item.id)}">
            <h4 class="pd-block-title">插件设置</h4>
            <div class="pd-settings-body"><span class="plugin-note">正在读取设置…</span></div>
          </div>` : ''}
          ${String(item.changelog || '').trim() ? `<div class="pd-block">
            <h4 class="pd-block-title">更新日志</h4>
            <div class="pd-readme">${formatMinimalMarkdown(String(item.changelog).trim(), { rich: true })}</div>
          </div>` : ''}
          <div class="pd-block">
            <h4 class="pd-block-title">它要哪些权限</h4>
            ${permissionListHtml(item.capabilities)}
          </div>
          ${(Array.isArray(item.httpDomains) && item.httpDomains.length)
            || (Array.isArray(item.approvals) && item.approvals.length) ? `
          <div class="pd-block">
            <h4 class="pd-block-title">网络与写操作</h4>
            ${Array.isArray(item.httpDomains) && item.httpDomains.length
              ? `<div class="plugin-note">会访问：${item.httpDomains.map(esc).join('、')}</div>` : ''}
            ${Array.isArray(item.approvals) && item.approvals.length
              ? `<div class="plugin-warn">写动作（每次执行需管理员批准具体目标）：${item.approvals
                .map((approval) => esc(approval.label || approval.action)).join('、')}</div>` : ''}
          </div>` : ''}
        </div>

        <aside class="plugin-detail-aside">
          ${tags.length ? `<div class="pd-side">
            <div class="pd-side-label">标签</div>
            <div class="plugin-detail-tags">${tags.map((tag) => `<button type="button" class="plugin-tag is-btn" data-plugin-tag="${esc(tag)}">${esc(tag)}</button>`).join('')}</div>
          </div>` : ''}
          ${links ? `<div class="pd-side">
            <div class="pd-side-label">资源</div>
            <div class="pd-side-links">${links}</div>
          </div>` : ''}
          ${item.author ? `<div class="pd-side">
            <div class="pd-side-label">作者</div>
            <div class="plugin-author">
              <span class="plugin-author-ico" data-tile-hue="${tileHue(item.author)}">${esc(String(item.author || '?').slice(0, 1).toUpperCase())}</span>
              <div>
                <div class="plugin-author-name">${esc(item.author)}</div>
                <div class="plugin-author-sub">${esc(authorSub)}</div>
              </div>
            </div>
          </div>` : ''}
          <div class="pd-side">
            <div class="pd-side-label">出处与指纹</div>
            <div class="plugin-fp"><code>${esc(String(item.sha256 || ''))}</code></div>
            <div class="plugin-note">装之前宿主按这份 sha256 校验，走镜像/加速站也一样 —— 内容被换过会直接拒装。</div>
          </div>
        </aside>
      </div>

      ${related.length ? `
      <div class="plugin-related">
        <h5>相关插件</h5>
        <div class="plugin-related-grid">${related.map(({ item: other }) => `
          <button type="button" class="plugin-related-item" data-plugin-open="${esc(other.id)}">
            ${monoHtml(other, { off: Boolean(other.revoked) })}
            <span class="u-min-0">
              <span class="plugin-related-name">${esc(itemName(other))}</span>
              <span class="plugin-related-desc">${esc(other.description)}</span>
            </span>
          </button>`).join('')}</div>
      </div>` : ''}
      ${skipped && skipped.length ? skippedLine(skipped) : ''}
    </div>`;
}

export { renderPluginDetail };
