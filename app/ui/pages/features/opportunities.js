import { FRIEND_OPPORTUNITY_STATUS } from '../../core/constants.js';
import { $, esc } from '../../core/dom.js';

function prepareFriendOpportunities(status) {
  const box = $('#identity-friend-opportunities');
  if (!box) return;
  const feature = status?.friendProposal || {};
  if (!feature.enabled || feature.mode !== 'triggered') {
    box.innerHTML = '<div class="empty-hint">当前使用提示词提名模式，没有消息触发记录</div>';
    return;
  }
  // 同 loadIncomingFriendRequests：身份库没起来时下面这个接口是 409
  if (status?.active === false) {
    box.innerHTML = '<div class="empty-hint">统一身份库没有启动：先看页面上提示的启动错误</div>';
    return;
  }
  return box;
}

function paintFriendOpportunities(box, data, { fmtTime, fmtTok }) {
  const opportunities = data.opportunities || [];
  if (!opportunities.length) {
    box.innerHTML = '<div class="empty-hint">尚无抽签或评估记录</div>';
    return;
  }
  box.innerHTML = `<table class="identity-pilot-table">
    <thead><tr><th>对象</th><th>结果</th><th>门槛快照</th><th>抽签</th><th>评分</th><th>时间</th></tr></thead>
    <tbody>${opportunities.map((item) => {
      const eligibility = item.eligibility || {};
      const review = item.review || {};
      return `<tr>
        <td><strong>${esc(item.primaryName || item.userId)}</strong><small><code>${esc(item.userId)}</code> · <code>${esc(item.sourceChatKey)}</code></small></td>
        <td>${esc(FRIEND_OPPORTUNITY_STATUS[item.status] || item.status)}${item.reason ? `<small>${esc(item.reason)}</small>` : ''}</td>
        <td>${fmtTok(eligibility.messageCount || 0)} 条 · ${fmtTok(eligibility.activeDays || 0)} 天 · ${fmtTok(eligibility.directExchanges || 0)} 次双向</td>
        <td>${(Number(item.probability || 0) * 100).toFixed(2)}%<small>随机值 ${Number(item.randomValue || 0).toFixed(4)}</small></td>
        <td>${Number.isFinite(Number(review.score)) ? `${Number(review.score).toFixed(1)} / 100` : '-'}</td>
        <td>${esc(fmtTime(item.createdAt))}</td>
      </tr>`;
    }).join('')}</tbody>
  </table>`;
}

export { prepareFriendOpportunities, paintFriendOpportunities };
