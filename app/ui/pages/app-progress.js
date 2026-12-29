import { UPDATE_ACTIVE_STATUSES, UPDATE_PHASE_LABELS, UPDATE_STATUS_LABELS } from '../core/constants.js';

function updateProgressStage(update = {}) {
  const status = String(update.status || '');
  if (update.busy !== true || !UPDATE_ACTIVE_STATUSES.has(status)) return '';
  const phase = String(update.phase || '');
  // 排队时 phase 还是上一轮的残留值，先看 status
  const label = status === 'queued'
    ? UPDATE_STATUS_LABELS.queued
    : (UPDATE_PHASE_LABELS[phase] || UPDATE_STATUS_LABELS[status] || '更新进行中');
  // targetVersion 只有"手动更新提交时"和"更新器解析出 Release 后"才有；
  // 不能拿 state.version 兜底 —— 那是状态文件的 schema 版本（恒为 1）。
  const version = String(update.targetVersion || '').trim();
  // 连通性测试（probe）只探通道、不部署，文案别说成"正在更新"
  const probe = String(update.mode || '') === 'probe';
  return probe ? `正在探测更新通道：${label}` : `正在更新${version ? `到 ${version}` : ''}：${label}`;
}

function formatProgressElapsed(update, { formatElapsed }) {
  if (update.busy !== true) return '';
  const now = Date.now();
  const started = Number(update.startedAt || 0) || Number(update.updatedAt || 0);
  const stageAt = Number(update.progressAt || 0) || started;
  const parts = [];
  if (stageAt) parts.push(`本阶段 ${formatElapsed((now - stageAt) / 1000)}`);
  if (started && stageAt && started !== stageAt) parts.push(`总计 ${formatElapsed((now - started) / 1000)}`);
  return parts.join(' · ');
}

function composeProgressText(update, { updateProgressElapsed }) {
  const stage = updateProgressStage(update);
  if (!stage) return '';
  const elapsed = updateProgressElapsed(update);
  return elapsed ? `${stage} · ${elapsed}` : stage;
}

export { updateProgressStage, formatProgressElapsed, composeProgressText };
