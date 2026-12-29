// 控制页的易变字段：就地更新文本/类，不重建 DOM（也就不会闪）
function patchControlFields(box, statuses, update, {
  fmtTime, formatRevision, legacyServiceDeployed, serviceTileState, versionWithRevision,
  startUpdateProgressTicker, state, renderUpdateCheckNote, updateProgressStage, updateProgressElapsed,
  updateProgressText
}) {
  if (!box) return;
  const labels = {
    idle: '等待检查', disabled: '已暂停', queued: '等待启动', checking: '检查更新',
    testing: '验证更新', deploying: '部署中', succeeded: '更新成功',
    'no-update': '已是最新', failed: '更新失败'
  };
  const updateState = update.status === 'failed'
    ? labels.failed
    : update.enabled ? (labels[update.status] || '等待检查') : '已暂停';
  const revision = formatRevision;
  const setText = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };

  // 服务卡片状态
  for (const [id, status] of statuses) {
    const el = box.querySelector('[data-hub-service="' + id + '"] .control-service-state');
    if (!el) continue;
    const tile = serviceTileState(id, status);
    setText(el, tile.text);
    const cls = 'control-service-state ' + tile.cls;
    if (el.className !== cls) el.className = cls;
  }
  // 旧架构入口每次同步都跟着状态走：结构只在首次建，光在模板里判断的话，
  // 部署重启期间 integrations 拉取失败重建页面后，入口可能一直留在页面上（与"未部署"的卡片自相矛盾）。
  const legacyEntry = box.querySelector('[data-hub-legacy-entry="bridge"]');
  if (legacyEntry) legacyEntry.classList.toggle('hidden', !legacyServiceDeployed(statuses, 'bridge'));

  // QQ 登录状态：控制页的扫码入口旁边要能直接看到"登没登上"，不然用户扫码后
  // 还得回总览看 OneBot 状态。
  const onebot = state.status?.onebot || {};
  const qqState = document.getElementById('control-qq-state');
  if (qqState) {
    const nick = onebot.self?.nickname ? String(onebot.self.nickname) : '';
    const text = onebot.connected
      ? `OneBot 已连接${nick ? ` · ${nick}` : ''}`
      : (onebot.everConnected ? 'OneBot 未连接（曾连上过）' : 'OneBot 还没连上');
    setText(qqState, text);
    qqState.className = `chip ${onebot.connected ? 'ok' : (onebot.everConnected ? 'warn' : '')}`;
  }

  // 部署状态徽标
  const badge = box.querySelector('[data-hub-deploy-state]');
  if (badge) {
    setText(badge, updateState);
    const cls = 'control-service-state ' + (update.status === 'failed' ? 'offline' : update.enabled ? 'online' : '');
    if (badge.className !== cls) badge.className = cls;
  }

  // 版本与检查时间
  const summary = {
    current: versionWithRevision(state.appVersion, update.currentRevision),
    target: revision(update.targetRevision),
    lastCheck: update.lastCheckAt ? fmtTime(update.lastCheckAt) : '-',
    nextCheck: update.nextCheckAt ? fmtTime(update.nextCheckAt) : '-'
  };
  for (const [field, text] of Object.entries(summary)) {
    setText(box.querySelector('[data-hub-deploy="' + field + '"]'), text);
  }

  // 上次更新检查的说明也要跟着刷新：它原先只在首建 HTML 时渲染一次，之后 SSE 推来的新结论
  // （连不上 GitHub / 发现新 Release / 已是最新）都进不了这一行（2026-10-01 审查）。
  setText(box.querySelector('[data-hub-update-check]'), renderUpdateCheckNote(update));

  // 输入框：只在用户没在编辑、且值确实不同时同步
  const syncInput = (id, value) => {
    const el = document.getElementById(id);
    if (!el || document.activeElement === el) return;
    const next = String(value ?? '');
    if (el.value !== next) el.value = next;
  };
  syncInput('auto-update-owner', update.ownerUin || '');
  syncInput('auto-update-interval', update.intervalHours || 6);

  // 错误行
  const errorBox = document.getElementById('hub-deploy-error');
  if (errorBox) {
    setText(errorBox, update.error || '');
    errorBox.classList.toggle('hidden', !update.error);
  }

  // 更新进度：排队 / 检查 / 测试 / 部署 各阶段显示一行带耗时，跑完自动隐藏
  const progressBox = document.getElementById('hub-deploy-progress');
  if (progressBox) {
    const line = updateProgressText(update);
    // 阶段走 aria-live（变化时播报），耗时放 aria-hidden —— 否则读屏每秒念一次
    setText(document.getElementById('hub-deploy-progress-text'), updateProgressStage(update));
    setText(document.getElementById('hub-deploy-progress-elapsed'), updateProgressElapsed(update));
    progressBox.classList.toggle('hidden', !line);
    if (line) startUpdateProgressTicker();
  }

  // 按钮可用性 / 暂停与恢复的显隐
  const runBtn = document.getElementById('auto-update-run');
  if (runBtn) runBtn.disabled = !update.installed || update.busy === true;
  const saveBtn = document.getElementById('auto-update-save');
  if (saveBtn) saveBtn.disabled = update.busy === true;
  const pauseBtn = document.getElementById('auto-update-pause');
  if (pauseBtn) {
    pauseBtn.hidden = update.enabled !== true;
    pauseBtn.disabled = update.busy === true;
  }
  const resumeBtn = document.getElementById('auto-update-resume');
  if (resumeBtn) {
    resumeBtn.hidden = update.enabled === true;
    resumeBtn.disabled = !update.installed || update.busy === true;
  }
}

export { patchControlFields };
