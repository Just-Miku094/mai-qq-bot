import { reconcile } from './auto-update/receipt.mjs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { autoUpdatePaths } from '../src/auto-update.js';
import { normalizeUpdateNetworkSettings } from '../src/update-network.js';
import { createLocks } from './auto-update/locks.mjs';
import { createCommands } from './auto-update/commands.mjs';
import { run } from './auto-update/runner.mjs';
import { onFailure } from './auto-update/failure.mjs';

const { values } = parseArgs({
  options: {
    'app-dir': { type: 'string' },
    'data-dir': { type: 'string' },
    service: { type: 'string' }
  }
});

const appDir = path.resolve(values['app-dir'] || path.resolve(import.meta.dirname, '..'));
const dataDir = path.resolve(values['data-dir'] || process.env.QQ_AGENT_DATA_DIR || path.join(appDir, 'data'));
const service = String(values.service || '').trim();
if (!service || !/^[A-Za-z0-9_-]+$/.test(service)) {
  throw new Error('--service is required and must be a valid systemd unit prefix');
}

const paths = autoUpdatePaths(dataDir);
const configFile = path.join(dataDir, 'config.json');
const deploymentFile = path.join(appDir, '.deployment.json');
const notifyAttempts = Math.min(
  30,
  Math.max(1, Number(process.env.QQ_AGENT_UPDATE_NOTIFY_ATTEMPTS) || 30)
);
const notifyRetryMs = Math.min(
  10_000,
  Math.max(10, Number(process.env.QQ_AGENT_UPDATE_NOTIFY_RETRY_MS) || 1_000)
);

const controller = new AbortController();
const cancel = () => controller.abort(new Error('Update cancelled'));
process.on('SIGTERM', cancel);
process.on('SIGINT', cancel);
const ctx = {
  signal: controller.signal,
  appDir, dataDir, paths, configFile, deploymentFile, service, notifyAttempts, notifyRetryMs,
  mode: 'scheduled', phase: 'startup', cfg: {}, workDir: '', repository: '', branch: 'main',
  targetRevision: '', targetVersion: '', probeStartedAt: 0, networkSettings: normalizeUpdateNetworkSettings()
};
ctx.locks = createLocks(ctx);
try {
  ctx.locks.acquireLock();
  ctx.runId = ctx.locks.runId;
  if (!await reconcile(ctx)) await run(ctx, createCommands(ctx));
} catch (error) {
  if (ctx.retain || (ctx.phase === 'deploying' && error?.code !== 'UPDATE_BUSY')) {
    console.error('[auto-update] Deployment requires manual verification');
    process.exitCode = 1;
  } else {
    await onFailure(ctx, error);
  }
} finally {
  process.off('SIGTERM', cancel);
  process.off('SIGINT', cancel);
  if (ctx.locks.releaseLock({ retain: ctx.retain }) === false) process.exitCode = 1;
}
