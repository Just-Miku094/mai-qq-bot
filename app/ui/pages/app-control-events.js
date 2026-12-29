import { runControlHealth, fetchControlObservability } from './app-health.js';
import { fetchBackupStatus, requestBackupNow, runStorageCompress, loadGroupPolicy } from './app-maintenance.js';
import { collectUpdateForm, submitUpdateForm, submitConsolePassword } from './app-maintenance-settings.js';
import { loadRuntimeDiagnostics } from './runtime-diagnostics.js';
import { $ } from '../core/dom.js';

// 首次建结构后绑定一次事件即可（DOM 不再重建，不需要重复绑）
function wireControlPanel({
  state, bindPeekToggle, pauseAutoUpdate, runManualUpdate, fmtTime, clampInt,
  loadControlHub, askForConfirmation, renderControlHub
}) {
  function loadControlObservability() { return fetchControlObservability({ fmtTime }); }
  function loadBackupStatus() { return fetchBackupStatus({ askForConfirmation, fmtTime }); }
  function runBackupNow() { return requestBackupNow({ askForConfirmation }); }
  function autoUpdateSettingsBody() { return collectUpdateForm({ clampInt }); }
  function saveAutoUpdateSettings(resume) { return submitUpdateForm(resume, { askForConfirmation, state, renderControlHub, autoUpdateSettingsBody }); }
  function changeSnowLumaPassword(event) { return submitConsolePassword(event, { askForConfirmation }); }

  const box = $('#control-page');
  if (!box) return;
  $('#control-refresh')?.addEventListener('click', () => loadControlHub({ force: true }));
  $('#runtime-refresh')?.addEventListener('click', loadRuntimeDiagnostics);
  $('#control-health-run')?.addEventListener('click', runControlHealth);
  $('#control-observability-refresh')?.addEventListener('click', loadControlObservability);
  $('#control-backup-refresh')?.addEventListener('click', loadBackupStatus);
  $('#control-backup-run')?.addEventListener('click', runBackupNow);
  $('#control-storage-compress')?.addEventListener('click', runStorageCompress);
  $('#control-group-policy-refresh')?.addEventListener('click', loadGroupPolicy);
  void loadBackupStatus();
  void loadGroupPolicy();
  $('#auto-update-save')?.addEventListener('click', () => saveAutoUpdateSettings(false));
  $('#auto-update-run')?.addEventListener('click', runManualUpdate);
  $('#auto-update-resume')?.addEventListener('click', () => saveAutoUpdateSettings(true));
  $('#auto-update-pause')?.addEventListener('click', pauseAutoUpdate);
  // 「去设置」这种跳转按钮改由全局委托处理（见 init）：它现在出现在控制页、人物印象页、
  // 异常处理页、观测页——原来只绑 #control-page，别处的按钮点了没反应。
  // SnowLuma 改密钥的三格也是"正在输入"的 → 本地明文开关
  for (const field of ['current', 'new', 'confirm']) {
    bindPeekToggle(`snowluma-${field}-peek`, `snowluma-${field}-password`);
  }
  $('#snowluma-password-form')?.addEventListener('submit', changeSnowLumaPassword);
}

export { wireControlPanel };
