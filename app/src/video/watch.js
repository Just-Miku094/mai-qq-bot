import { startVideoWatch } from './metrics.js';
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
    const trace = startVideoWatch();
    let unknown = false, acquired = false;
    try {
      signal.throwIfAborted();
      check();
      if (busy) {
        trace.busy();
        return {reason:'busy'};
      }
      acquired = busy = true;
      return await trackMedia(signal,async active => {
        const deadline = AbortSignal.timeout(60000);
        const limited = AbortSignal.any([active,deadline]);
        const unbind = trace.bind(limited, deadline, agent);
        const verify = () => {
          limited.throwIfAborted();
          try { check(); }
          catch (error) {
            trace.source(error);
            throw error;
          }
          try {
            if (!allowed(agent,chatKey,command)) throw new Error('unavailable');
          } catch (error) {
            trace.blocked(agent);
            throw error;
          }
        };
        try {
          verify();
          trace.begin('ticket');
          const ticket = book({chatKey,mid:entry.mid});
          trace.settle(ticket);
          if (ticket !== 'ok') return {reason:ticket};
          trace.begin('download');
          const clip = await download({input,signal:limited,check:verify});
          if (!clip?.buffer) {
            const reason = clip?.reason || 'unavailable';
            trace.settle(reason === 'ok' ? null : reason);
            return {reason};
          }
          try {
            trace.settle('ok');
            verify();
            trace.begin('recognition');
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
            trace.settle(typeof observation === 'string' && observation.trim() ? 'ok' : null);
            return {observation, audio:clip.audio === true, unknown};
          } finally { clip.buffer.fill(0); }
        } finally { unbind(); }
      });
    } catch (error) {
      trace.fault(error,agent,signal);
      if (!acquired) throw error;
      try {
        signal.throwIfAborted();
        check();
      } catch (source) {
        trace.fault(source,agent,signal);
        throw source;
      }
      if (error?.code === 'DELIVERY_CANCELLED') throw error;
      return {reason:'unavailable',unknown};
    } finally {
      if (acquired) busy = false;
      trace.finish(unknown);
    }
  };
}

export const watchVideo = createWatcher();
