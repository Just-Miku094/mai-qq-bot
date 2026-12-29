import { $ } from '../core/dom.js';
import { api } from '../core/api.js';

function collectUpdateForm({ clampInt }) {
  return {
    ownerUin: $('#auto-update-owner')?.value?.trim() || '',
    intervalHours: clampInt($('#auto-update-interval')?.value, 1, 168, 6)
  };
}

async function submitUpdateForm(resume, { askForConfirmation, state, renderControlHub, autoUpdateSettingsBody }) {
  const result = $('#auto-update-result');
  if (resume && !await askForConfirmation('恢复定时拉取 GitHub 并自动部署？部署失败时会自动暂停并通知管理员。')) {
    return;
  }
  if (result) result.textContent = resume ? '正在恢复…' : '正在保存…';
  try {
    const response = await api(
      resume ? '/api/auto-update/resume' : '/api/auto-update/settings',
      {
        method: resume ? 'POST' : 'PUT',
        body: JSON.stringify({
          ...autoUpdateSettingsBody(),
          ...(resume ? { confirm: true } : {})
        })
      }
    );
    state.autoUpdateStatus = response.status;
    renderControlHub(state.integrationStatus || {});
  } catch (error) {
    if (result) {
      result.textContent = `操作失败：${error.message}`;
      result.className = 'control-result error';
    }
  }
}

// ── 发现新版本提示（只在控制台打开时检查一次；失败静默）───────────────────────
async function readUpdateNotice({ state, openUpdateNoticeDialog }) {
  // 容器部署由镜像管理：弹"发现新版本 / 立即更新"只会把用户引到一个点不动的按钮。
  if (state.config?.runtime?.container === true) return;
  let payload = null;
  try {
    payload = await api('/api/auto-update/check');
  } catch {
    return;
  }
  const notice = payload?.notice || {};
  if (!notice.available) return;
  const version = String(notice.version || '');
  // 「忽略」只屏蔽这一个版本；出现新的 tag 时照常提示
  if (version && version === String(payload.ignoredVersion || '')) return;
  // 已经有一次部署在队列里/正在跑：别再弹。
  // 部署完成前 deployed-revision 还是旧的，光比版本会一直认为"有新版本没装"，
  // 于是每次刷新都弹一遍，看着像"点了更新没反应"（2026-09-21 反馈）。
  // 版本号可能还没解析出来（更新器跑到 testing 阶段才写），所以"排队中且不知道版本"
  // 也要压住；但 probe（只探连通性、不部署）不算。
  const pending = payload?.pending || null;
  if (pending && pending.mode !== 'probe'
    && (!pending.version || String(pending.version) === version)) return;
  openUpdateNoticeDialog(notice);
}

function showUpdateDialog(notice, { formatReleaseNotes, state }) {
  const dialog = $('#update-notice');
  if (!dialog) return;
  // deployed 是提交 SHA，截 7 位；revision 是 Release tag，不能按 SHA 截断
  //（v0.10.10 截成 v0.10.1 会被读成另一个版本）
  const shortSha = (value) => String(value || '').slice(0, 7);
  state.updateNoticeVersion = String(notice.version || '');
  $('#update-notice-title').textContent = notice.version ? `发现新版本 ${notice.version}` : '发现新版本';
  $('#update-notice-sub').textContent = [
    String(notice.name || '').trim(),
    `当前 ${shortSha(notice.deployed) || '未知'} → 最新 ${String(notice.revision || '').trim() || '未知'}`,
    Number(notice.commitCount) > 0 ? `${Number(notice.commitCount)} 个新提交` : ''
  ].filter(Boolean).join(' · ');
  $('#update-notice-notes').innerHTML = String(notice.body || '').trim()
    ? formatReleaseNotes(notice.body)
    : '本次更新还没有发布说明，可以先到仓库看提交记录。';
  const result = $('#update-notice-result');
  if (result) { result.textContent = ''; result.className = 'control-result muted'; }
  const runBtn = $('#update-notice-run');
  if (runBtn) runBtn.disabled = false;
  const ignoreBtn = $('#update-notice-ignore');
  if (ignoreBtn) ignoreBtn.hidden = !notice.version; // 没有 tag 时没法精确忽略
  if (!dialog.open) dialog.showModal();
}

async function submitConsolePassword(event, { askForConfirmation }) {
  event.preventDefault();
  const form = event.currentTarget;
  const currentPassword = $('#snowluma-current-password')?.value || '';
  const newPassword = $('#snowluma-new-password')?.value || '';
  const confirmPassword = $('#snowluma-confirm-password')?.value || '';
  const result = $('#snowluma-password-result');
  if (newPassword !== confirmPassword) {
    result.textContent = '两次输入的新密钥不一致。';
    result.className = 'control-result error';
    return;
  }
  if (
    newPassword.length < 10
    || !/[a-z]/.test(newPassword)
    || !/[A-Z]/.test(newPassword)
    || !/[^A-Za-z0-9\s]/.test(newPassword)
    || /\s/.test(newPassword)
  ) {
    result.textContent = '新密钥至少 10 位，且需包含大小写字母和特殊符号。';
    result.className = 'control-result error';
    return;
  }
  if (!await askForConfirmation('更新 SnowLuma 登录密钥并注销其现有 WebUI 会话？')) return;
  const button = $('#snowluma-password-submit');
  button.disabled = true;
  result.textContent = '正在更新…';
  result.className = 'control-result muted';
  try {
    await api('/api/integrations/snowluma/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword, confirmPassword })
    });
    form.reset();
    result.textContent = 'SnowLuma 登录密钥已更新。';
    result.className = 'control-result success';
  } catch (error) {
    result.textContent = `更新失败：${error.message}`;
    result.className = 'control-result error';
  } finally {
    button.disabled = false;
  }
}

export { collectUpdateForm, submitUpdateForm, readUpdateNotice, showUpdateDialog, submitConsolePassword };
