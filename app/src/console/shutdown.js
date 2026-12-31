import { beginSettlementDrain, endSettlementDrain } from '../core/sessions-retry.js';
import { closeMediaIntake } from '../core/media-lifecycle.js';
import { settleWithDeadline } from '../core/util.js';

// One shared deadline leaves time for the service entry point (25s) and systemd (30s).
// Keep the transport and message store alive until work that owns them has settled.
export async function drainApplication({
  graceMs, log, stopIngress, abortIngress, onebot, orchestrator, stopProducers,
  dailyMoments, lifeFeed, qzoneInteractions, groupGame, groupDigest, adminBriefing,
  styleDistiller, autoUpdate, pluginRegistry, mcpManager, livingMemory, sender,
  collectionTasks = [], expireCollections,
  ingress, deferredIngestTasks, httpTasks, startup, stopPilots, server, sseClients,
  memory, sessions, store
}) {
  const started = performance.now();
  const remaining = (until = 22000) => Math.max(0, Math.ceil(started + until - performance.now()));
  const grace = Number.isFinite(graceMs) ? Math.min(12000, Math.max(0, graceMs)) : 6000;
  const failures = new Set();
  // Always attach rejection handlers, including to operations launched late in shutdown.
  function run(name, action) {
    const fail = () => { failures.add(name); };
    try { return Promise.resolve(action()).catch(fail); }
    catch { fail(); return Promise.resolve(); }
  }
  const settle = (tasks, limit, until) => settleWithDeadline(tasks, Math.min(limit, remaining(until)));
  const accepted = () => [...ingress.values(), ...deferredIngestTasks];
  const waitPending = async (snapshot, until) => {
    while (remaining(until)) {
      const pending = snapshot();
      if (!pending.length) return;
      await settleWithDeadline(pending, remaining(until));
    }
  };

  beginSettlementDrain(sessions, started + 22000);
  stopIngress();
  onebot.beginDrain();
  orchestrator.beginDrain();
  const media = closeMediaIntake();
  const producers = [
    ...stopProducers(run), run('updates', () => autoUpdate.stop()),
    run('feed', () => lifeFeed.drain()), run('game', () => groupGame.drain()),
    run('digest', () => groupDigest.drain()), run('briefing', () => adminBriefing.drain()),
    run('style', () => styleDistiller.drain()), dailyMoments.running, qzoneInteractions.running,
    startup
  ].filter(Boolean);

  // Enrichment already has a durable placeholder. Don't let an unresponsive lookup
  // consume the grace period allocated to conversations and active codecs.
  const enrichment = waitPending(accepted, Math.min(grace, 600)).then(abortIngress);
  const work = () => [...httpTasks, ...orchestrator.runTasks, ...media.pending(), ...collectionTasks];
  const barrier = () => [...accepted(), ...work(), ...sessions.pendingWrites()];
  await settle([enrichment, ...producers, waitPending(work, grace),
    run('send', () => sender.drain({ timeoutMs: remaining(grace) }))], grace, grace);

  abortIngress();
  expireCollections?.();
  orchestrator.beginShutdown();
  media.cancel();
  const pending = barrier();
  if (pending.length || !remaining(grace)) onebot.abortRequests();
  if (httpTasks.size) server.closeAllConnections?.();
  const stopped = [
    run('moments', () => dailyMoments.abort()), run('interactions', () => qzoneInteractions.abort()),
    run('plugins', () => pluginRegistry.stop()), run('mcp', () => mcpManager.close()),
    run('turns', () => orchestrator.abortAll())
  ];
  await settle([...producers, ...stopped, waitPending(barrier, 16000)], 6000, 16000);
  await settle([run('memory', () => livingMemory.drain(remaining(18500))),
    ...stopPilots(run)], 3000, 18500);
  await settle([run('delivery', () => sender.drain({ timeoutMs: remaining(20000) }))], 3000, 20000);
  onebot.close();
  for (const client of sseClients) run('stream', () => client.end());
  const httpClosed = new Promise(resolve => {
    server.close(resolve);
    server.closeIdleConnections?.();
  });
  await settle([httpClosed, waitPending(barrier, 22000)], 2000);
  endSettlementDrain(sessions);
  server.closeAllConnections?.();
  if (barrier().length) failures.add('inflight');
  if (failures.size) log('[shutdown] 未正常收尾的阶段数 ' + failures.size);
  try { memory.close(); } finally { store.close(); }
  if (sessions.pendingWrites().length) throw new Error('会话快照未完成收尾');
  if (media.pending().length) throw new Error('媒体任务未完成回收');
}
