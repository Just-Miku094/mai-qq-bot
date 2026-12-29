import { api } from '../../core/api.js';
import { $, esc } from '../../core/dom.js';

async function actOnIncomingFriend(id, decision, remark, { loadFriendFeaturePage, askForConfirmation }) {
  if (decision === 'reject') {
    if (!await askForConfirmation('拒绝这条好友请求？拒绝后无法撤回，结果未知时系统不会自动重试。')) return;
  }
  const payload = { decision };
  const cleanRemark = String(remark || '').trim().slice(0, 40);
  if (decision === 'approve' && cleanRemark) payload.remark = cleanRemark;
  const result = await api(
    `/api/identity-pilot/incoming-friend-requests/${encodeURIComponent(id)}/decision`,
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );
  await loadFriendFeaturePage();
  const note = result.note || (decision === 'approve' ? '已处理好友请求' : '已拒绝好友请求');
  const statusEl = $('#friend-feature-state');
  if (statusEl) statusEl.textContent = note;
  const saveResult = $('#friend-feature-save-result');
  if (saveResult) saveResult.textContent = note;
}

async function actOnFriendProposal(id, decision, { loadFriendFeaturePage, askForConfirmation, state }) {
  const activeDispatch = state.config?.identityPilot?.friendProposal?.activeDispatchEnabled === true;
  const confirmText = activeDispatch
    ? '批准这个好友候选并立即调用 SnowLuma 发送申请？发送结果未知时系统不会自动重试。'
    : '批准这个好友候选？主动发送实验开关未开启，批准后仍需在 QQ 客户端手动添加。';
  if (decision === 'approve' && !await askForConfirmation(confirmText)) {
    return;
  }
  const result = await api(`/api/identity-pilot/friend-proposals/${encodeURIComponent(id)}/decision`, {
    method: 'POST',
    body: JSON.stringify({ decision })
  });
  await loadFriendFeaturePage();
  const status = $('#friend-feature-state');
  if (status) status.textContent = result.note;
}

// 外层是 Promise.allSettled，不再替它兜错：失败要显示在这个框里，
// 否则页面看起来像"没有好友请求"，而不是"读不到"
function showFriendReadError(box, error) {
  box.innerHTML = `<div class="empty-hint">读取失败：${esc(error.message)}</div>`;
}

export { showFriendReadError, actOnIncomingFriend, actOnFriendProposal };
