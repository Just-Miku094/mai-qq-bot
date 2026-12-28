import { AsyncLocalStorage } from 'node:async_hooks';
import { createVideoPlayer } from './player.mjs';
import { toVisionImage } from '../../app/src/llm/gemini-media-inline.js';
import { addAbortListener } from 'node:events';

// The host owns its account and the model. Only the scope of the current
// request may consume its frame. No tool actions or outbound queues here.
export function createVideoRuntime({
  enabled = false, automatic = false, requestFrame, recommendationFrame,
  readVideo, requestObservation, recommendationObservation, autoVideo=false, compactAuto=false,
  nextRecommendation, isIdle, canRun, signal, intervalMs = 3600000,
  ...options
} = {}) {
  if (typeof compactAuto!=='boolean' || (compactAuto && !autoVideo) || typeof autoVideo!=='boolean' || (readVideo !== undefined &&
      (typeof readVideo!=='function' || typeof requestObservation!=='function'))
      || (autoVideo && (!automatic || !readVideo || typeof recommendationObservation!=='function')))
    throw new TypeError('invalid video host');
  if (!(signal instanceof AbortSignal) || typeof requestFrame !== 'function'
    || typeof canRun !== 'function' || !Number.isSafeInteger(intervalMs)
    || intervalMs < 60000 || intervalMs > 86400000
    || (automatic && typeof recommendationFrame !== 'function')) throw new TypeError('invalid host');
  const contextStore = new AsyncLocalStorage();
  const automaticContext = Object.freeze({ automatic:true });
  let stopped = signal.aborted;
  let timer;
  let subscription;
  const requireIdle = () => isIdle?.() === true;
  const allowed = () => !stopped && !signal.aborted && canRun() === true;
  const player = createVideoPlayer({
    ...options, enabled, automatic, nextRecommendation,
    isIdle: automatic ? isIdle : undefined, canRun: allowed,
    wantsCompact:()=>compactAuto && contextStore.getStore()?.automatic===true,
    wantsVideo:()=> {
      const c=contextStore.getStore();
      return !!c && (!c.automatic || autoVideo);
    },
    inspectVideo:readVideo ? async ({buffer,signal:active})=>{
      const context=contextStore.getStore();
      const live=()=>context && allowed() && (!context.automatic || (autoVideo && requireIdle()));
      active.throwIfAborted();
      if (!live()) return false;
      // Never pass scope, title, recommendation, URL or chat to the reader.
      const observation=await readVideo({buffer,signal:active});
      active.throwIfAborted();
      if (!live() || typeof observation!=='string' || !observation.trim() || observation.length>2048) return false;
      const accepted=context.automatic
        ? await recommendationObservation({observation,signal:active})
        : await requestObservation({observation,signal:active,scope:context.scope});
      active.throwIfAborted();
      return live() && accepted===true;
    } : undefined,
    async inspect({buffer, signal: active}) {
      const context = contextStore.getStore();
      if (!context) return false;
      active.throwIfAborted();
      const live = () => allowed() && (!context.automatic || requireIdle());
      if (!live()) return false;
      const {dataUrl} = await toVisionImage(buffer,'image/jpeg',active);
      active.throwIfAborted();
      if (!live() || !dataUrl?.startsWith('data:image/jpeg;base64,')) return false;
      const frame = {type:'image_url', image_url:{url:dataUrl}};
      const inspected = context.automatic
        ? await recommendationFrame({frame,signal:active})
        : await requestFrame({frame,signal:active,scope:context.scope});
      active.throwIfAborted();
      return live() && inspected === true;
    }
  });
  function schedule() {
    if (!enabled || !automatic || stopped || timer) return;
    timer = setTimeout(async () => {
      timer = undefined;
      try { await contextStore.run(automaticContext, player.tick, {signal}); }
      finally { schedule(); }
    },intervalMs);
    timer.unref?.();
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
    subscription?.[Symbol.dispose]();
    player.stop();
  }
  if (stopped) stop();
  else { subscription=addAbortListener(signal,stop); schedule(); }
  return Object.freeze({request:form=>contextStore.run({automatic:false,scope:form?.scope},player.request,form),
    tick:args=>contextStore.run(automaticContext,player.tick,args),stats:player.stats,stop});
}
