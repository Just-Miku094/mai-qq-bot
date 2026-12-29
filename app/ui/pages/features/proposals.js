import { FRIEND_PROPOSAL_REASON, FRIEND_PROPOSAL_STATUS } from '../../core/constants.js';
import { $, esc } from '../../core/dom.js';

function prepareFriendProposals(status) {
  const box = $('#identity-friend-proposals');
  const protocol = $('#identity-friend-protocol');
  if (!box) return;
  const feature = status?.friendProposal || {};
  if (protocol) {
    protocol.textContent = feature.activeDispatchEnabled
      ? `${feature.protocolNote || '主动发送实验协议已开启。'} 仅明确成功才标记已提交；结果未知时禁止自动重试。`
      : '主动发送实验开关已关闭；管理员批准后保留为待手动执行。';
  }
  if (!feature.enabled) {
    box.innerHTML = '<div class="empty-hint">主动好友候选当前关闭</div>';
    return;
  }
  // 同 loadIncomingFriendRequests：身份库没起来时下面两个接口都是 409
  if (status?.active === false) {
    box.innerHTML = '<div class="empty-hint">统一身份库没有启动：先看页面上提示的启动错误</div>';
    return;
  }
  return box;
}

function paintFriendProposals(box, data, { fmtTime, decideFriendProposal }) {
  const proposals = data.proposals || [];
  if (!proposals.length) {
    box.innerHTML = '<div class="empty-hint">当前没有好友候选</div>';
    return;
  }
  box.innerHTML = `<table class="identity-pilot-table">
    <thead><tr><th>对象</th><th>理由</th><th>来源</th><th>状态</th><th>时间</th><th>操作</th></tr></thead>
    <tbody>${proposals.map((proposal) => `<tr>
      <td><strong>${esc(proposal.primaryName || proposal.userId)}</strong><small><code>${esc(proposal.userId)}</code></small></td>
      <td><strong>${esc(FRIEND_PROPOSAL_REASON[proposal.reasonCode] || proposal.reasonCode)}</strong><small>${esc(proposal.reason)}</small>${proposal.verificationMessage ? `<small>验证：${esc(proposal.verificationMessage)}</small>` : ''}</td>
      <td><code>${esc(proposal.sourceChatKey)}</code></td>
      <td>${esc(FRIEND_PROPOSAL_STATUS[proposal.status] || proposal.status)}${proposal.dispatchError ? `<small>${esc(proposal.dispatchError)}</small>` : ''}</td>
      <td>${esc(fmtTime(proposal.createdAt))}</td>
      <td>${proposal.status === 'pending'
        ? `<button type="button" class="btn btn-small proposal-decision" data-id="${esc(proposal.id)}" data-decision="approve">批准</button>
           <button type="button" class="btn btn-small proposal-decision" data-id="${esc(proposal.id)}" data-decision="reject">拒绝</button>`
        : '-'}</td>
    </tr>`).join('')}</tbody>
  </table>`;
  box.querySelectorAll('.proposal-decision').forEach((button) => {
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await decideFriendProposal(button.dataset.id, button.dataset.decision);
      } catch (error) {
        const node = $('#friend-feature-state');
        if (node) node.textContent = `审批失败：${error.message}`;
        button.disabled = false;
      }
    });
  });
}

export { prepareFriendProposals, paintFriendProposals };
