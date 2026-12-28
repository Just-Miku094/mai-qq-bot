import { ownsStatus } from './receipt.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { readObject, writeObject } from './files.mjs';
import { autoUpdateOwner, readAutoUpdateState, writeAutoUpdateState } from '../../src/auto-update.js';
import { normalizeUpdateNetworkSettings } from '../../src/update-network.js';

function safeFailure(error) {
  const message = String(error?.message || '');
  if (/^(Automatic update repository is not an approved GitHub HTTPS URL|Automatic update branch is invalid|Deployment metadata does not match this installation|Candidate test failed #\d{1,7}|Source validation failed: [A-Z_]+|Command output limit exceeded|Update command timeout|HTTP \d{3})$/.test(message)) return message;
  return 'Update failed during validation or execution';
}

function disableAutoUpdate(ctx) {
  const { configFile } = ctx;
  const current = readObject(configFile);
  if (JSON.stringify(current.autoUpdate) !== JSON.stringify(ctx.cfg.autoUpdate)) return current;
  const baseline = JSON.stringify(current);
  current.autoUpdate = {
    ...(current.autoUpdate || {}),
    enabled: false
  };
  writeObject(configFile, current, baseline);
  ctx.cfg = current;
  return current;
}

async function notifyFailure(currentConfig, ctx) {
  const { notifyAttempts, notifyRetryMs, signal } = ctx;
  const host = ['0.0.0.0', '::', '[::]'].includes(String(currentConfig.server?.host || ''))
    ? '127.0.0.1'
    : String(currentConfig.server?.host || '127.0.0.1');
  if (!['127.0.0.1', '::1', 'localhost', '[::1]'].includes(host)) return false;
  const displayHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const url = `http://${displayHost}:${Number(currentConfig.server?.port) || 3210}/api/auto-update/notify-pending`;
  for (let attempt = 0; attempt < notifyAttempts; attempt += 1) {
    signal.throwIfAborted();
    const notification = readAutoUpdateState(ctx.dataDir).notification;
    if (!ownsStatus(ctx, ctx.runId) || !notification?.pending || notification.deliveryUnknown) return false;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-console-token': String(currentConfig.server?.token || '')
        },
        body: '{}',
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)])
      });
      if (response.ok) return true;
    } catch {
      // A failed deployment may still be restoring the Agent.
    }
    if (attempt + 1 < notifyAttempts) await delay(notifyRetryMs, undefined, { signal });
  }
  return false;
}


export async function onFailure(ctx, error) {
  const { dataDir, mode, phase, cfg, configFile, repository, branch, probeStartedAt, targetRevision, targetVersion } = ctx;
  if (ctx.claimed && !ownsStatus(ctx, ctx.runId)) {
    process.exitCode = 1;
    return;
  }
  if (ctx.signal.aborted) {
    const current = readAutoUpdateState(dataDir);
    if (ctx.runId && current.runId === ctx.runId && current.status !== 'queued') {
      writeAutoUpdateState(dataDir, {
        status: 'idle', phase: 'complete', reason: 'cancelled', completedAt: Date.now()
      });
    }
    process.exitCode = 1;
  } else if (error?.code === 'UPDATE_BUSY') {
    console.log(`[auto-update] ${error.message}`);
    process.exitCode = 0;
  } else if (mode === 'probe') {
    const message = safeFailure(error);
    writeAutoUpdateState(dataDir, {
      status: 'idle',
      mode: 'probe',
      phase: 'complete',
      completedAt: Date.now(),
      error: '',
      connectivity: {
        status: 'failed',
        transport: '',
        checkedAt: Date.now(),
        attempts: Number(error?.attempts) || 1,
        latencyMs: probeStartedAt ? Date.now() - probeStartedAt : 0,
        repository,
        branch,
        revision: '',
        error: message
      }
    });
    console.error(`[auto-update] connectivity probe failed: ${message}`);
    process.exitCode = 0;
  } else {
    const message = safeFailure(error);
    const pending = readAutoUpdateState(dataDir).notification || {};
    const preserve = pending.deliveryUnknown || pending.pending;
    let currentConfig = cfg;
    try {
      if (!currentConfig || !Object.keys(currentConfig).length) currentConfig = readObject(configFile);
    } catch { currentConfig = {}; }
    const failurePolicy = normalizeUpdateNetworkSettings(currentConfig.autoUpdate || {});
    if (failurePolicy.disableOnFailure) {
      try { currentConfig = disableAutoUpdate(ctx); } catch { /* state still records autoDisabled */ }
    }
    writeAutoUpdateState(dataDir, {
      status: 'failed',
      runId: ctx.runId,
      mode,
      phase,
      completedAt: Date.now(),
      targetRevision,
      targetVersion,
      error: message,
      autoDisabled: failurePolicy.disableOnFailure,
      ...(phase === 'connectivity' ? {
        connectivity: {
          status: 'failed',
          checkedAt: Date.now(),
          attempts: Number(error?.attempts) || 1,
          latencyMs: probeStartedAt ? Date.now() - probeStartedAt : 0,
          repository,
          branch,
          revision: '',
          error: message
        }
      } : {}),
      notification: preserve ? pending : {
        pending: true,
        deliveryUnknown: false,
        ownerUin: autoUpdateOwner(currentConfig),
        sentAt: 0,
        error: ''
      }
    });
    console.error(`[auto-update] ${message}`);
    try { if (!preserve) await notifyFailure(currentConfig, ctx); } catch { /* keep pending notification on disk */ }
    process.exitCode = 1;
  }
}
