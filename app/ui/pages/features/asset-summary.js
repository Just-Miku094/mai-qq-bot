import { esc } from '../../core/dom.js';

function assetStateText(active, exists, activeText = '运行中') {
  if (active) return activeText;
  if (exists) return '已存储 · 未接入';
  return '未接入';
}

function assetSummaryHtml(overview, { fmtTok }) {
  const stickers = overview.stickers || {};
  const slang = overview.slang || {};
  const slangPilot = overview.slangPilot || {};
  return `
    <div class="asset-summary">
      <button type="button" class="asset-summary-item" data-asset-kind="stickers">
        <span>表情包</span><strong>${fmtTok(stickers.total)}</strong>
        <small>${stickers.enabled ? `已备注 ${fmtTok(stickers.annotated)}` : '功能已关闭'}</small>
      </button>
      <button type="button" class="asset-summary-item" data-asset-kind="slang">
        <span>黑话</span><strong>${fmtTok(slang.total)}</strong>
        <small>${assetStateText(slang.active, slang.exists)}</small>
      </button>
      <button type="button" class="asset-summary-item" data-asset-kind="slang-research">
        <span>黑话研究</span><strong>${fmtTok(
          (slangPilot.pendingResearch || 0) + (slangPilot.pendingAdmission || 0)
        )}</strong>
        <small>${slangPilot.active ? '等待审批' : '实验开关关闭'}</small>
      </button>
    </div>`;
}

function stickerCardsHtml(data, { fmtTok, state }) {
  const entries = data?.entries || [];
  if (!entries.length) {
    return '<div class="empty-hint">当前表情包库为空</div>';
  }
  // QQ 收藏表情有上限（非会员 500）：满了之后新收藏只能进本地图库 —— 那种在群里是以"图片"
  // 发出去的（不是表情）。这句就是解释"为什么最近像图片"（2026-09-27 用户反馈）。
  const fav = data?.qqFavorites || null;
  const favHint = fav && (fav.full || (fav.count != null && fav.count >= 400))
    ? `<div class="hint u-heading-gap">QQ 收藏表情已占 ${fav.count ?? '?'}/500`
      + `${fav.full ? '（已满）' : ''}：新收藏会存进本地图库 —— 本地图库的条目在群里以<strong>图片</strong>发出（不是表情），`
      + '上面标「AI 收藏 / 手动」的就是这一类。想让它当表情发，需要在手机 QQ 里腾出收藏位。</div>'
    : '';
  return favHint + `<div class="asset-sticker-grid">${entries.map((entry) => {
    const title = entry.localNote || entry.desc || entry.id;
    const tags = (entry.tags || []).map((tag) => `<span>${esc(tag)}</span>`).join('');
    const selected = (state.assetStickerSelectedIds || []).includes(String(entry.id));
    return `<article class="asset-sticker ${selected ? 'selected' : ''}">
      ${state.assetStickerSelectMode ? `<label class="asset-sticker-select"><input type="checkbox" data-sticker-select="${esc(entry.id)}" ${selected ? 'checked' : ''} aria-label="选择表情 ${esc(title)}" /></label>` : ''}
      <div class="asset-sticker-media">
        ${entry.hasImage
          ? `<img loading="lazy" src="/api/assets/stickers/image?id=${encodeURIComponent(entry.id)}" alt="${esc(title)}" />`
          : '<span class="muted">无图片</span>'}
      </div>
      <div class="asset-sticker-body">
        <strong title="${esc(title)}">${esc(title)}</strong>
        ${entry.desc && entry.localNote ? `<span title="${esc(entry.desc)}">${esc(entry.desc)}</span>` : ''}
        ${tags ? `<div class="asset-tags">${tags}</div>` : ''}
        <small>${entry.source === 'qq' ? 'QQ 收藏' : entry.source === 'ai' ? 'AI 收藏' : '手动'} · 使用 ${fmtTok(entry.useCount)} 次</small>
        <div class="asset-actions">
          <button type="button" class="btn btn-small asset-edit" data-asset-id="${esc(entry.id)}">编辑</button>
          <button type="button" class="btn btn-small btn-danger asset-delete" data-asset-id="${esc(entry.id)}">删除</button>
        </div>
      </div>
    </article>`;
  }).join('')}</div>`;
}

export { assetSummaryHtml, stickerCardsHtml };
