import { createVideoQueue } from './queue.mjs';
import { createVideoEvidence } from './evidence.mjs';
import { createBilibiliCapture } from './capture.mjs';

// Nothing happens on import. The host owns the account, schedule and turn scope.
// Explicit requests work without an account. Recommendations require a provider.
export function createVideoPlayer({
  enabled = false, automatic = false, nextRecommendation, isIdle,
  canRun = () => true, inspect, inspectVideo, wantsVideo, wantsCompact, fetchBinary, level = 'frame',
  autoLimit = 2, requestLimit = 12, now
} = {}) {
  if (typeof enabled !== 'boolean' || typeof automatic !== 'boolean'
      || typeof canRun !== 'function' ||
      (automatic && (typeof nextRecommendation !== 'function' || typeof isIdle !== 'function'))) {
    throw new TypeError('invalid video player options');
  }
  const capture = createBilibiliCapture({ enabled, level, fetchBinary });
  const evidence = createVideoEvidence({ capture, inspect, inspectVideo, wantsVideo, wantsCompact, drain:true, timeoutMs: inspectVideo?60000:25000 });
  const q = createVideoQueue({
    nextRecommendation: automatic ? nextRecommendation : undefined,
    canRun: () => enabled && canRun() === true, isIdle, watch: evidence.watch,
    autoLimit: automatic ? autoLimit : 0, requestLimit, now, timeoutMs:inspectVideo?65000:30000
  });
  return Object.freeze({
    request: q.request,
    tick: automatic ? q.tick : async () => ({ status:'inactive' }),
    stop: q.stop,
    stats: () => Object.freeze({ queue:q.stats(), capture:evidence.stats() })
  });
}
