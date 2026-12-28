import path from 'node:path';
import { readObject, rawRevision } from './files.mjs';
import { begin, healthy, patchOwn, reconcile, settled, watchSnapshot } from './receipt.mjs';
import { checkInstallation } from './policy.mjs';

export async function deploy(ctx, transport, runtimeEnv, { command }) {
  const { mode, appDir, dataDir, workDir, cfg, service, repository, branch, targetRevision, targetVersion } = ctx;
  const wasHealthy = await healthy(ctx);
  ctx.signal.throwIfAborted();
  checkInstallation(readObject(ctx.deploymentFile), ctx);
  if (rawRevision(dataDir) !== ctx.previousRevision ||
      JSON.stringify(readObject(ctx.configFile).autoUpdate) !== JSON.stringify(cfg.autoUpdate)) {
    throw new Error('Deployment input changed');
  }
  let receipt;
  try {
    receipt = begin(ctx, transport, wasHealthy);
  } catch (error) {
    if (error.busy) patchOwn(ctx, ctx.runId, {
      status: 'idle', phase: 'complete', completedAt: Date.now(), reason: 'deployment-busy'
    });
    throw error;
  }
  ctx.phase = 'deploying';
  if (!patchOwn(ctx, ctx.runId, {
    status: 'deploying', phase: 'deploying', mode, progressAt: Date.now(), targetRevision, targetVersion, transport
  })) {
    settled(ctx, receipt, 'busy');
    return reconcile(ctx);
  }
  try {
    await command('/bin/bash', [
      path.join(workDir, 'deploy.sh'),
      '--install-dir', appDir,
      '--data-dir', dataDir,
      '--host', String(cfg.server?.host || '127.0.0.1'),
      '--port', String(Number(cfg.server?.port) || 3210),
      '--service', service,
      '--node', process.execPath,
      // 期望的来源仓库/分支透传给部署侧：与安装记录比对，堵"在错误源码树里跑 deploy.sh"。
      // 自动更新发起的部署里，控制台设置就是真相源 —— 校验侧对"更新器驱动"的不一致按警告
      // 处理（见 verify-deployment-target.mjs），否则改过分支的实例会永久卡死在拒绝部署上。
      '--repository', repository,
      '--branch', branch
    ], {
      cwd: workDir,
      onOutput: watchSnapshot(ctx, receipt),
      timeout: 20 * 60 * 1000,
      env: {
        ...runtimeEnv,
        QQ_AGENT_SOURCE_REVISION: targetRevision,
        QQ_AGENT_REPOSITORY: repository,
        QQ_AGENT_BRANCH: branch
      }
    });
  } catch (error) {
    settled(ctx, receipt, error.busy && !receipt.snapshot ? 'busy' : 'failed');
    return reconcile(ctx);
  }
  settled(ctx, receipt, 'returned');
  await reconcile(ctx);
}
