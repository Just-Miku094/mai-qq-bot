import { randomBytes } from 'node:crypto';
import { getConfig, getConfigGeneration, holdRuntimePause, readConfigSnapshot } from '../core/config.js';
import { beginRuntimeTransition, getRuntimeRecovery } from '../core/runtime-transition.js';
import { deviceGuard } from './config/device-guard.js';
import { createRevisions } from './config/revisions.js';

const contexts = new WeakMap();
const previewLifetime = 60_000;
const previewLimit = 128;
const skips = ['resume-skip', 'activate-skip'];

function controlFor(router) {
  let state = contexts.get(router);
  if (!state) {
    state = { versions: createRevisions(), epoch: 0, previews: new Map() };
    contexts.set(router, state);
  }
  return state;
}

function snapshot(state, orchestrator, cfg) {
  const recovery = getRuntimeRecovery();
  return {
    generation: getConfigGeneration(),
    config: {
      epoch: state.epoch,
      mode: cfg.runtime?.mode || 'observe',
      paused: orchestrator.paused === true,
      recovery: Boolean(recovery),
      ...(recovery && { recoveryStage: recovery.stage })
    }
  };
}

// Issuing a fresh read must not revoke another device's unchanged view.
// No file access, full configuration or message enumeration on status polls.
export function runtimeStatus(router, orchestrator, cfg) {
  const state = controlFor(router);
  const view = snapshot(state, orchestrator, cfg);
  const { mode, paused, recovery, recoveryStage } = view.config;
  return { version: state.versions.issue(view), mode, paused, recovery, ...(recovery && { recoveryStage }) };
}

function changed(state) {
  state.epoch++;
  state.previews.clear();
}

function reject(status = 409) {
  throw Object.assign(new Error('Runtime request rejected'), { httpStatus: status });
}

function fields(body, expected) {
  return Object.keys(body).length === expected.length && expected.every(k => Object.hasOwn(body, k));
}

function checkRequest(body, preview) {
  const { action, version } = body;
  if (!['resume', 'activate', ...skips].includes(action) || typeof version !== 'string') reject(400);
  const keys = ['action', 'version'];
  if (preview) {
    if (!skips.includes(action) || !fields(body, keys)) reject(400);
    return;
  }
  if (action === 'resume') {
    if (body.paused !== false) reject(400);
    keys.push('paused');
  }
  if (action === 'activate' || action === 'activate-skip') {
    if (body.mode !== 'active' || body.skipBacklog !== (action === 'activate-skip')) reject(400);
    if (body.confirmExclusive !== true) reject();
    keys.push('mode', 'confirmExclusive', 'skipBacklog');
  }
  if (skips.includes(action)) {
    if (typeof body.ticket !== 'string') reject();
    keys.push('ticket');
  }
  if (!fields(body, keys)) reject(400);
}

function checkView(state, orchestrator, body) {
  const { config, diskText } = readConfigSnapshot();
  const view = snapshot(state, orchestrator, config);
  if (!state.versions.matches(body.version, view)) reject();
  const { paused, mode, recovery } = view.config;
  if (config.runtime?.paused !== paused || config.runtime?.mode !== mode) reject();
  if (!['observe', 'active'].includes(mode) || (recovery && body.action !== 'resume')) reject();
  if (body.action.startsWith('resume') ? !paused : mode !== 'observe') reject();
  return diskText === null;
}

function preview(state, store, body, recheck) {
  const { version, action } = body;
  const scope = store.backlogScope(action);
  recheck();
  const now = performance.now();
  for (const [token, prior] of state.previews) {
    if (now >= prior.expires) state.previews.delete(token);
  }
  if (state.previews.size >= previewLimit) state.previews.delete(state.previews.keys().next().value);
  const ticket = randomBytes(32).toString('base64url');
  state.previews.set(ticket, { version, action, scope, expires: now + previewLifetime });
  return { ok: true, action, pending: scope.pending, deferred: scope.deferred, ticket };
}

function checkedSelection(state, { version, action, ticket }) {
  if (!skips.includes(action)) return null;
  const item = state.previews.get(ticket);
  if (!item || item.version !== version || item.action !== action || !(performance.now() < item.expires)) reject();
  return item.scope;
}

function receipt(orchestrator, counts) {
  return { ok: true, mode: getConfig().runtime?.mode || 'observe', paused: orchestrator.paused === true,
    pending: counts?.pending ?? 0, deferred: counts?.deferred ?? 0 };
}

function halt(deps, reason) {
  deps.orchestrator.applyRuntimePause(true, reason);
  deps.getSlangPilot()?.abortResearch('机器人已暂停');
}

function reschedule(deps, mode) {
  deps.groupDigest.reconfigure();
  deps.adminBriefing.reconfigure();
  if (mode === 'active') deps.getSlangPilot()?.resumeQueued();
  deps.emit('status', { mode });
}

// A stop must not depend on a preview or a fresh tab. If persistence fails,
// keep the in-process send gate closed even when the disk still says active.
function emergency(state, deps, pause) {
  changed(state);
  try {
    deps.updateConfig({ runtime: pause ? { paused: true } : { mode: 'observe' } },
      { protectedWrite: true, runtimeOnly: true });
    readConfigSnapshot();
  } catch (err) {
    holdRuntimePause(true);
    halt(deps, 'runtime-save-failed');
    throw err;
  }
  if (pause) {
    holdRuntimePause(false);
    halt(deps, 'manual');
  } else {
    deps.orchestrator.cancelPendingRuns();
    deps.getSlangPilot()?.abortResearch('机器人已切换到观察模式');
    reschedule(deps, 'observe');
  }
  return receipt(deps.orchestrator);
}

function commit(state, deps, body, recheck) {
  const { store, orchestrator } = deps;
  const { action } = body;
  const resume = action.startsWith('resume');
  const selection = checkedSelection(state, body);
  let tx;
  let counts;
  function install() {
    // Check again after obtaining the write lock and comparing the whole
    // selection. An expired confirmation must still roll back all row changes.
    const freshInstall = recheck();
    checkedSelection(state, body);
    tx = beginRuntimeTransition(action, freshInstall);
    if (resume) tx.closeHistory();
    deps.updateConfig({ runtime: resume ? { paused: false } : { mode: 'active' } },
      { protectedWrite: true, runtimeOnly: true });
    tx.installed();
    // A replacement during the checkpoint must not acknowledge this batch.
    readConfigSnapshot();
  }
  try {
    if (selection) counts = store.commitBacklog(action, selection, install);
    else install();
    if (selection) readConfigSnapshot();
    tx.finish(readConfigSnapshot);
  } catch (err) {
    tx?.fail();
    if (tx || err?.code === 'RUNTIME_TRANSITION') {
      changed(state);
      if (getRuntimeRecovery()) halt(deps, 'runtime-transition');
    }
    throw err;
  }

  // Nothing below this point is allowed to re-enter installation on failure.
  changed(state);
  if (resume) {
    holdRuntimePause(false);
    orchestrator.applyRuntimePause(false);
    deps.getSlangPilot()?.resumeQueued();
    if (selection) deps.emit('chat-update', '*');
    else orchestrator.drainBacklogAfterResume();
  } else reschedule(deps, 'active');
  return receipt(orchestrator, counts);
}

function failure(json, res, err) {
  const status = err?.httpStatus;
  if (status === 400) return json(res, 400, { ok: false, error: '操作参数有误' });
  if (status === 503) return json(res, 503, { ok: false, error: '服务正在停止或暂不可用' });
  if (err?.code === 'BACKLOG_LIMIT') {
    return json(res, 409, { ok: false, error: '单个会话的待处理消息过多，请先核实积压' });
  }
  if (status === 409 || err?.code === 'CONFIG_CONFLICT' || err?.code === 'BACKLOG_STALE') {
    return json(res, 409, { ok: false, error: '运行状态或积压已变化，请刷新页面重新确认' });
  }
  return json(res, 500, { ok: false, error: '操作未能确认，请先核对运行状态和消息处理情况' });
}

export function runtimeHandler(router, deps, route) {
  const state = controlFor(router);
  const guard = deviceGuard(router, deps);
  return guard.uploaded(deps.readBody, (req, res, body) => {
    const { orchestrator, json } = deps;
    function available() {
      if (guard.stopping() || orchestrator.draining || req.aborted || req.socket?.destroyed || res.destroyed) reject(503);
    }
    function recheck() {
      available();
      return checkView(state, orchestrator, body);
    }
    let reply;
    try {
      available();
      if (!body || typeof body !== 'object' || Array.isArray(body)) reject(400);
      if (route === 'pause') {
        if (typeof body.paused !== 'boolean' || !fields(body, ['paused'])) reject(400);
        if (!body.paused) reject();
        reply = emergency(state, deps, true);
      } else if (route === 'mode') {
        if (body.mode === 'active') reject();
        if (body.mode !== 'observe' || !Object.keys(body).every(k => k === 'mode'
          || (['confirmExclusive', 'skipBacklog'].includes(k) && body[k] === false))) reject(400);
        reply = emergency(state, deps, false);
      } else {
        checkRequest(body, route === 'preview');
        recheck();
        reply = route === 'preview' ? preview(state, deps.store, body, recheck) : commit(state, deps, body, recheck);
      }
    } catch (err) {
      return failure(json, res, err);
    }
    return json(res, 200, reply);
  });
}
