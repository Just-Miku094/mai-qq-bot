import { api } from '../../core/api.js';
import { $ } from '../../core/dom.js';

function experimentStatusNodes() {
  const identityNode = $('#experiment-identity-state');
  const friendNode = $('#experiment-auto-friend-state');
  const slangNode = $('#slang-pilot-state');
  const incidentNode = $('#incident-pilot-state');
  const livingNode = $('#living-memory-state');
  const livingBadge = $('#living-memory-badge');
  return { identityNode, friendNode, slangNode, incidentNode, livingNode, livingBadge };
}

function requestExperimentStatuses() {
  return Promise.allSettled([
    api('/api/identity-pilot/status'),
    api('/api/slang-pilot/status'),
    api('/api/incident-pilot/status'),
    api('/api/living-memory/status')
  ]);
}

function paintExperimentStatuses(state, { identityNode, friendNode, slangNode, incidentNode, livingNode, livingBadge },
  [identityResult, slangResult, incidentResult, livingResult]) {
  if (identityResult.status === 'fulfilled') {
    const identity = identityResult.value;
    if (identityNode) {
      identityNode.textContent = `${identity.active ? '运行中' : identity.enabled ? '启动失败' : '已停用'} · ${state.config?.identityPilot?.graduated === true ? '已固化' : '实验中'}`;
    }
    if (friendNode) {
      const active = identity.active
        && identity.friendProposal?.enabled === true
        && identity.incomingFriendRequest?.enabled === true;
      friendNode.textContent = `${active ? '运行中' : '已停用'} · ${state.config?.identityPilot?.friendProposal?.graduated === true ? '已固化' : '实验中'}`;
    }
  } else {
    for (const node of [identityNode, friendNode]) {
      if (node) node.textContent = `状态读取失败：${identityResult.reason?.message || identityResult.reason}`;
    }
  }
  if (slangNode && slangResult.status === 'fulfilled') {
    const slang = slangResult.value;
    slangNode.textContent = `${slang.active ? '运行中' : slang.enabled ? '启动失败' : '已停用'} · ${state.config?.slangPilot?.graduated === true ? '已固化' : '实验中'}`;
  } else if (slangNode) {
    slangNode.textContent = `状态读取失败：${slangResult.reason?.message || slangResult.reason}`;
  }
  if (incidentNode && incidentResult.status === 'fulfilled') {
    const incident = incidentResult.value;
    incidentNode.textContent =
      `${incident.active ? '运行中' : incident.enabled ? '启动失败' : '已停用'} · `
      + `${state.config?.incidentPilot?.graduated === true ? '已固化' : '实验中'}`;
  } else if (incidentNode) {
    incidentNode.textContent =
      `状态读取失败：${incidentResult.reason?.message || incidentResult.reason}`;
  }
  if (livingNode && livingResult.status === 'fulfilled') {
    const payload = livingResult.value || {};
    const cfg = payload.config || state.config?.livingMemory || {};
    const status = payload.status || {};
    const active = Number(status.stats?.active) || 0;
    const mode = cfg.graduated === true ? '已固化' : '实验中';
    if (livingBadge) {
      livingBadge.textContent = mode;
      livingBadge.classList.toggle('is-solid', cfg.graduated === true);
    }
    if (status.ok === false) {
      livingNode.textContent = `初始化失败：${status.error || '未知错误'}`;
    } else {
      const running = cfg.enabled !== true ? '已停用' : status.initialized === false ? '等待首条记忆' : '运行中';
      const recall = cfg.mode === 'active' ? '注入模式' : '影子模式';
      livingNode.textContent = `${running} · ${recall} · ${active} 条活跃记忆`;
    }
  } else if (livingNode) {
    livingNode.textContent = `状态读取失败：${livingResult.reason?.message || livingResult.reason}`;
  }
}

export { experimentStatusNodes, requestExperimentStatuses, paintExperimentStatuses };
