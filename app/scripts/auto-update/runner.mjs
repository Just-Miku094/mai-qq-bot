import { identity, ownsStatus } from './receipt.mjs';
import { noticeOptions } from './network.mjs';
import { consumeAutoUpdateRequest, readAutoUpdateState, autoUpdateOwner, writeAutoUpdateState } from '../../src/auto-update.js';
import { normalizeUpdateNetworkSettings } from '../../src/update-network.js';
import { checkForUpdate, readVersionAt } from '../../src/update-notice.js';
import { readObject, rawRevision } from './files.mjs';
import { checkSource, checkInstallation, releaseTarget } from './policy.mjs';
import { createTransport } from './transport.mjs';
import { validateCheckout } from './archive.mjs';
import { testCandidate } from './candidate.mjs';
import { deploy } from './deploy.mjs';

export async function run(ctx, commands) {
  const { dataDir, configFile, deploymentFile, appDir } = ctx;
  const request = consumeAutoUpdateRequest(dataDir);
  const mode = ctx.mode = request?.mode || 'scheduled';
  const cfg = ctx.cfg = readObject(configFile);
  const settings = cfg.autoUpdate || {};
  ctx.networkSettings = normalizeUpdateNetworkSettings(settings);
  const previous = readAutoUpdateState(dataDir);
  // disableOnFailure 落下 enabled:false 后，控制台的任何一次保存都可能把主进程内存里的旧配置
  // （enabled:true）写回文件、把自停悄悄抹掉 —— 升级自停还得认数据目录里的 autoDisabled，
  // 它只由更新器自己与被显式 resume 的控制台接口读写（2026-10-07 复审 P2）。
  if (mode === 'scheduled' && (settings.enabled !== true || previous.autoDisabled === true)) return;

  const now = Date.now();
  const intervalMs = Math.max(1, Number(settings.intervalHours) || 6) * 60 * 60 * 1000;
  if (
    mode === 'scheduled'
    && Number(previous.lastCheckAt || 0) > 0
    && now < Number(previous.lastCheckAt) + intervalMs
  ) {
    return;
  }

  const repository = ctx.repository = String(settings.repository || '').trim();
  const branch = ctx.branch = String(settings.branch || 'main').trim();
  checkSource(repository, branch);
  checkInstallation(readObject(deploymentFile), ctx);
  const { ensureRepository, connect, verifySelection, resolveTargetRevision, materializeSource }
    = createTransport(ctx, commands);
  let phase = ctx.phase = 'connectivity';
  ctx.previousRevision = rawRevision(dataDir);
  const currentRevision = ctx.previousRevision.replace(/-dirty$/, '');
  function checkpoint() {
    ctx.signal.throwIfAborted();
    if (!ownsStatus(ctx, ctx.runId)) throw new Error('Update superseded');
  }
  writeAutoUpdateState(dataDir, {
    status: 'checking',
    runId: ctx.runId,
    mode,
    phase,
    startedAt: now,
    progressAt: now,
    completedAt: 0,
    ...(mode === 'scheduled' ? { lastCheckAt: now } : {}),
    currentRevision,
    targetRevision: '',
    targetVersion: '',
    // 每次运行显式清空：状态是浅合并的，不清会残留上一次成功的通道值
    transport: '',
    error: '',
    // 上一轮还没送出去的失败/结果未知通知（disableOnFailure=false 时会留 pending）不能被这次写入清掉，
    // 否则管理员永远收不到那条告警（docs/AUTO_UPDATE.md 承诺"保留 pending 等重连"；2026-10-13 全项目审查 P3）。
    ...(mode === 'probe' ? {} : { notification: (previous?.notification && (previous.notification.pending || previous.notification.deliveryUnknown))
      ? { ...previous.notification }
      : {
        pending: false,
        ownerUin: autoUpdateOwner(cfg),
        sentAt: 0,
        error: ''
      } }),
    connectivity: {
      status: 'testing',
      transport: '',
      checkedAt: 0,
      attempts: 0,
      latencyMs: 0,
      repository,
      branch,
      revision: '',
      error: ''
    }
  });

  ctx.claimed = true;
  await ensureRepository();
  checkpoint();
  const connectivity = await connect();
  checkpoint();
  let transport = connectivity.transport;
  writeAutoUpdateState(dataDir, { connectivity });
  if (mode === 'probe') {
    writeAutoUpdateState(dataDir, {
      status: 'idle',
      mode,
      phase: 'complete',
      completedAt: Date.now(),
      error: '',
      connectivity
    });
    return;
  }

  phase = ctx.phase = 'checking';
  writeAutoUpdateState(dataDir, {
    status: 'checking',
    mode,
    phase,
    lastCheckAt: now,
    // 阶段推进要续期：这一阶段包含 GitHub 查询与 git fetch，可能几分钟；
    // 不续期的话控制台进度行会把"整轮耗时"当成"本阶段耗时"显示。
    progressAt: Date.now(),
    connectivity
  });

  // 部署目标只认「已发布的 Release」：branch 上的日常提交不部署。
  // 判定与控制台弹窗共用 checkForUpdate，避免两边口径不一致。
  // 手动 update-now 是明确的重试意图：绕过"忽略该版本"——否则更新失败一次之后
  // 同名 Release 永远 no-update，只能手改 state 文件（Issue #7 踩到的坑）。
  // 版本判定读的是**这次要更新的那棵树**（--app-dir），不是更新器脚本所在树：
  // 两者在标准部署下相同，但显式传入才能覆盖"从别处运行更新器"和端到端用例。
  const notice = await checkForUpdate(dataDir, cfg, {
    ...noticeOptions(ctx),
    localVersion: readVersionAt(appDir) || undefined
  });
  checkpoint();
  if (notice.repository !== repository || notice.branch !== branch) throw new Error('Release source mismatch');
  const targetVersion = ctx.targetVersion = releaseTarget(notice, mode === 'manual' ? '' : previous?.ignoredVersion);
  if (!targetVersion) {
    console.log(`[auto-update] no released version to deploy (${notice?.reason || 'unknown'})`);
    writeAutoUpdateState(dataDir, {
      status: 'no-update',
      mode,
      phase: 'complete',
      completedAt: Date.now(),
      currentRevision,
      targetRevision: '',
      targetVersion: '',
      transport,
      // 原因进 state（此前只在日志里，控制台/接口看不到"为什么没更新"；2026-10-12 审查）
      reason: String(notice?.reason || 'unknown'),
      error: '',
      autoDisabled: false
    });
    return;
  }

  // 解析部署目标：git 通道 fetch + rev-parse，或 API 解析 tag → sha
  const resolved = await resolveTargetRevision(targetVersion, transport);
  checkpoint();
  transport = resolved.transport;
  const targetRevision = ctx.targetRevision = resolved.revision;

  if (currentRevision === targetRevision) {
    writeAutoUpdateState(dataDir, {
      status: 'no-update',
      mode,
      phase: 'complete',
      completedAt: Date.now(),
      currentRevision,
      targetRevision,
      targetVersion,
      transport,
      reason: 'revision-already-current',
      error: '',
      autoDisabled: false
    });
    return;
  }

  const workDir = ctx.workDir = ctx.locks.createWorkspace();
  transport = await materializeSource(workDir, targetRevision, transport, targetVersion);
  await validateCheckout(workDir, ctx);
  checkpoint();
  ctx.candidateIdentity = identity(workDir);

  phase = ctx.phase = 'testing';
  writeAutoUpdateState(dataDir, {
    status: 'testing',
    mode,
    phase,
    targetRevision,
    targetVersion,
    transport,
    progressAt: Date.now()   // 给"卡住 30 分钟就放开提示"当基准：阶段推进要续期
  });
  const runtimeEnv = await testCandidate(ctx, commands);
  checkpoint();
  await verifySelection(targetVersion, transport, targetRevision);
  checkpoint();
  await deploy(ctx, transport, runtimeEnv, commands);
}
