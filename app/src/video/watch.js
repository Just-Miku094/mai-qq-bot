import { canRun } from '../core/access.js';
import { budgetStatus } from '../core/budget.js';
import { getConfig } from '../core/config.js';
import { DATA_DIR } from '../core/paths.js';
import { todayKey } from '../core/util.js';
import { trackMedia } from '../core/media-lifecycle.js';
import { defaultAcpAccess } from '../maibot/acp-access.js';
import { defaultProQuotaRadar } from '../maibot/pro-quota-radar.js';
import { createVideoTickets } from './tickets.js';
import { createAcpVideo } from './acp-video.js';
import { fetchClip } from './capture.js';

const MODEL = 'gemini-4-neon';
export function enabled(cfg) {
  const api = cfg?.api;
  return process.env.QQ_AGENT_BILI_VIDEO !== '0' && api?.apiFormat === 'acp'
    && api.model === MODEL && api.acp?.model === MODEL && api.thinking?.chat === 'low'
    && /^\/[^\0]+\/agy$/.test(api.acp.command) && api.vision !== false
    && cfg.messageTypes?.images !== false && cfg.messageTypes?.videoFrames !== false
    && cfg.webSearch?.enabled !== false;
}

function reserve(key) {
  const ledger = createVideoTickets({dataDir: DATA_DIR});
  try { return ledger.reserve(key); }
  finally { ledger.close(); }
}

function available(agent, chatKey, command) {
  const cfg = getConfig();
  if (agent.aborted || agent.draining || !canRun(chatKey) || !enabled(cfg)
      || cfg.api.acp.command !== command || budgetStatus(cfg, agent.sessions.todayUsage(todayKey())).exceeded)
    return false;
  defaultAcpAccess.assertOpen();
  const quota = defaultProQuotaRadar.getRoutingHint();
  return ![quota?.gemini, quota?.weekly?.gemini].some(q =>
    Number.isFinite(q?.remainingFraction) && q.remainingFraction <= 0.05);
}

// The gate is per worker. The persistent request window also covers overlapping
// workers and restarts. Its ticket is spent before even a short URL is resolved.
export function createWatcher({
  book = reserve, allowed = available, download = fetchClip, observer = createAcpVideo
} = {}) {
  let busy = false;
  return async function watch({agent,chatKey,entry,input,command,signal,check}) {
    signal.throwIfAborted();
    check();
    if (busy) return {reason:'busy'};
    busy = true;
    let unknown = false;
    try {
      return await trackMedia(signal,async active => {
        const limited = AbortSignal.any([active,AbortSignal.timeout(60000)]);
        const verify = () => {
          limited.throwIfAborted();
          check();
          if (!allowed(agent,chatKey,command)) throw new Error('unavailable');
        };
        verify();
        const ticket = book({chatKey,mid:entry.mid});
        if (ticket !== 'ok') return {reason:ticket};
        const clip = await download({input,signal:limited,check:verify});
        if (!clip?.buffer) return {reason:clip?.reason || 'unavailable'};
        try {
          verify();
          const inspect = observer({command,
            access:{assertOpen:verify,capture:error => defaultAcpAccess.capture(error)},
            recordUsage:row => {
              if (!row) { unknown=true; return; }
              return agent.sessions.recordExternalUsage(row,{model:MODEL,feature:'video'});
            }
          });
          const observation = await inspect({buffer:clip.buffer,signal:limited});
          limited.throwIfAborted();
          check();
          return {observation, audio:clip.audio === true, unknown};
        } finally { clip.buffer.fill(0); }
      });
    } catch (error) {
      signal.throwIfAborted();
      check();
      if (error?.code === 'DELIVERY_CANCELLED') throw error;
      return {reason:'unavailable',unknown};
    } finally { busy = false; }
  };
}

export const watchVideo = createWatcher();
