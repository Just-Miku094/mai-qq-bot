import { INCOMING_FRIEND_STATUS } from '../../core/constants.js';
import { $, esc } from '../../core/dom.js';

function prepareIncomingRequests(status) {
  const box = $('#identity-incoming-friend-requests');
  if (!box) return;
  const feature = status?.incomingFriendRequest || {};
  // 总开关开着、但统一身份库没起来（active=false，比如启动时出错）时，下面这个接口是 409：
  // 直接给提示，别让请求失败把整页（连同设置表单）换成一整块错误信息。
  if (status?.active === false) {
    box.innerHTML = '<div class="empty-hint">统一身份库没有启动：先看页面上提示的启动错误</div>';
    return;
  }
  if (!feature.enabled) {
    box.innerHTML = '<div class="empty-hint">入站好友请求审批当前关闭</div>';
    return;
  }
  return box;
}

function paintIncomingRequests(box, data, { state, fmtTime, decideIncomingFriendRequest }) {
  const requests = data.requests || [];
  if (!requests.length) {
    box.innerHTML = '<div class="empty-hint">当前没有收到好友请求</div>';
    return;
  }
  const privateAllow = Array.isArray(state.config?.allow?.private) ? state.config.allow.private : [];
  const openAllPrivate = state.config?.allowAllWhenEmpty !== false && privateAllow.length === 0;
  const whitelistCell = (request) => {
    if (request.whitelistError) return `<span title="${esc(request.whitelistError)}">失败</span>`;
    if (openAllPrivate && (request.status === 'accepted' || request.status === 'approved')) return '全员放行';
    if (request.whitelistApplied) return '已加入';
    return '-';
  };
  box.innerHTML = `<table class="identity-pilot-table">
    <thead><tr><th>申请人</th><th>验证消息</th><th>状态</th><th>私聊放行</th><th>时间</th><th>操作</th></tr></thead>
    <tbody>${requests.map((request) => `<tr>
      <td><strong>${esc(request.primaryName || request.userId)}</strong><small><code>${esc(request.userId)}</code></small></td>
      <td>${esc(request.comment || '（无）')}</td>
      <td>${esc(INCOMING_FRIEND_STATUS[request.status] || request.status)}${request.actionError ? `<small>${esc(request.actionError)}</small>` : ''}</td>
      <td>${whitelistCell(request)}</td>
      <td>${esc(fmtTime(request.createdAt))}</td>
      <td>${request.status === 'pending'
        ? `<div class="incoming-friend-actions">
            <input type="text" class="incoming-friend-remark" data-remark-for="${esc(request.id)}" placeholder="可选备注" maxlength="40" aria-label="好友备注" />
            <button type="button" class="btn btn-primary btn-small incoming-friend-decision" data-id="${esc(request.id)}" data-decision="approve">同意</button>
            <button type="button" class="btn btn-small btn-danger incoming-friend-decision" data-id="${esc(request.id)}" data-decision="reject">拒绝</button>
          </div>`
        : '-'}</td>
    </tr>`).join('')}</tbody>
  </table>`;
  box.querySelectorAll('.incoming-friend-decision').forEach((button) => {
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const remarkInput = button.closest?.('.incoming-friend-actions')?.querySelector?.('.incoming-friend-remark');
        const remark = button.dataset.decision === 'approve' ? (remarkInput?.value?.trim() || '') : '';
        await decideIncomingFriendRequest(button.dataset.id, button.dataset.decision, remark);
      } catch (error) {
        const node = $('#friend-feature-state');
        if (node) node.textContent = `审批失败：${error.message}`;
        button.disabled = false;
      }
    });
  });
}

export { prepareIncomingRequests, paintIncomingRequests };
