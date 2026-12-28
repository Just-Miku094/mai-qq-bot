import { esc } from '../core/dom.js';
import { relativeTime } from './plugin-format.js';

/** "另外 N 条被跳过"那一行（缺字段 / id 不合法 / 与靠前的来源重名都算）。 */
function skippedLine(skipped) {
  if (!Array.isArray(skipped) || !skipped.length) return '';
  return `<div class="hint u-mt-8">另外 ${skipped.length} 条被跳过（缺字段、id 不合法、或与靠前的来源重名）：${
    skipped.slice(0, 5).map((item) => `${esc(item.id || '(没有 id)')} —— ${esc(item.reason)}${item.source ? `（${esc(item.source)}）` : ''}`).join('；')
  }${skipped.length > 5 ? ' …' : ''}</div>`;
}

/**
 * 索引的两种说明，**分开放**（2026-10-17 用户反馈"索引在上面很难受"）：
 *
 *   · `indexWarnHtml` —— 只给"整份目录不可信"的情况（这次没拉到、正在用上次的缓存）。
 *     它说明的是"你现在看到的列表可能是旧的"，所以留在**工具栏下面**，不能压到列表底部。
 *   · `indexFootHtml` —— 正常状态的来源与条数，是"这份数据从哪来"的注脚。原来它是一行
 *     灰色提示顶在卡片上方（看起来像一条没放好的提示），现在挪到列表**尾部**当落款：
 *     需要核对来源的人会往下找，不关心的人不会被它挡在第一眼。
 */
function indexWarnHtml(index) {
  if (!index?.stale) return '';
  const when = relativeTime(String(index.staleAt || '')) || '刚刚';
  return `<span class="plugin-warn">索引这次没拉到（${esc(index.staleReason || '网络原因')}）`
    + `—— 下面是 ${esc(when)}读到的 ${Array.isArray(index.plugins) ? index.plugins.length : 0} 条，`
    + '装之前仍是按索引里的 sha256 校验。</span>';
}

/**
 * 页头那行索引状态：一句话说清"这份目录从哪来、几条"。
 * 与页脚那段不是重复：页头回答"数据可信吗"，页脚回答"哪个源出问题了"。
 */
function indexChipHtml(index) {
  if (index?.loading) return '索引：读取中…';
  if (index?.failed) return `索引：读取失败（显示上次的 ${Array.isArray(index.plugins) ? index.plugins.length : 0} 条）`;
  const sources = Array.isArray(index?.sources) ? index.sources : [];
  if (index?.stale) {
    return `索引：上次的 ${Array.isArray(index.plugins) ? index.plugins.length : 0} 条（这次没拉到）`;
  }
  const ok = sources.filter((item) => item.ok);
  if (!ok.length) return sources.length ? '索引：拉取失败' : '索引：未配置';
  const total = ok.reduce((n, item) => n + (Number(item.count) || 0), 0);
  // 这里是**纯文本**（调用方用 textContent 写入），不能预先转义 —— 否则带查询串的地址会显示成 &amp;
  return `索引：${ok.map((item) => item.name || item.url).join(' + ')} · ${total} 条`;
}

function indexFootHtml(index) {
  if (index?.loading) return '正在读取索引…';
  if (index?.failed) {
    return `索引这次拉取失败（${esc(index.error || '网络原因')}），下面是上次读到的 ${Array.isArray(index.plugins) ? index.plugins.length : 0} 条；装之前仍按索引里的 sha256 校验。`;
  }
  const sources = Array.isArray(index?.sources) ? index.sources : [];
  if (!sources.length) {
    return '没有配置索引来源（<code>plugins.indexUrls</code> / <code>plugins.indexUrl</code> 都是空的），'
      + '所以这里没有可一键安装的列表。「手动安装」仍然可用。';
  }
  return `索引来源：${sources.map((item) => {
    const label = `${esc(item.name || item.url)}${item.ok ? `（${item.count} 条）` : `（拉取失败：${esc(item.error || '未知原因')}）`}`;
    return label;
  }).join(' · ')}`;
}

export { indexChipHtml, indexWarnHtml, indexFootHtml, skippedLine };
