// Offline host contract. No timer, account, cookie, transport or sender on import.
// Only the host knows the active account, credentials, busy state and time policy.
import {createWatchLane} from './priority.mjs';

const allowedStatus = new Set(['busy','cancelled','preempted','stopped','failed','inactive',
  'unavailable','cooldown','budget','seen','empty','unsupported','observed','timeout']);
const result = status => Object.freeze({status:allowedStatus.has(status)?status:'failed'});
const valid = value => typeof value==='string' && /^BV[A-Za-z0-9]{10}$/.test(value);
const active = x => x?.enabled===true && x.authorized===true && x.idle===true &&
  x.permitted===true && x.fresh===true && x.draining===false &&
  Number.isSafeInteger(x.generation) && x.generation>0 && x.signal instanceof AbortSignal &&
  !x.signal.aborted;

export function createIdleViewing({
  state, budget, recommend, capture, observe, lane=createWatchLane(), deadlineMs=60000
}={}) {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs<1 || deadlineMs>60000)
    throw new TypeError('invalid deadline');
  let held=false;
  function ready() {
    return !held && [state,recommend,capture,observe,budget?.reserve,budget?.claim]
      .every(fn=>typeof fn==='function');
  }
  // Invalid credentials, access challenges and throttling require an explicit
  // operator recovery. There is no rotation, retry or generic feed fallback.
  const suspend = fault => {
    if (['auth','rate','challenge','paused','accounting','ACP_RATE_LIMITED','ACP_VERIFICATION_REQUIRED',
      'ACP_ACCESS_DENIED','401','403','429',401,403,429].includes(fault)) held=true;
  };
  const counts={};
  async function run() {
    if (!ready()) return 'inactive';
    const start=state();
    if (!active(start)) return 'inactive';
    const {generation,signal}=start;
    const timeout=AbortSignal.timeout(deadlineMs);
    const linked=AbortSignal.any([signal,timeout]);
    const job=await lane.background(linked,async granted=>{
      const check=()=>{
        granted.throwIfAborted();
        linked.throwIfAborted();
        const latest=state();
        if (!ready() || !active(latest) || latest.generation!==generation || latest.signal!==signal)
          throw new Error('invalidated');
      };
      let clip;
      try {
        check();
        const receipt=budget.reserve();
        if(receipt?.status!=='ok')
          return ['cooldown','budget'].includes(receipt?.status)?receipt.status:'unavailable';
        if (!receipt.ticket) return 'unavailable';
        check();
        const item=await recommend({signal:granted});
        suspend(item?.status);
        check();
        if (item?.status!=='ok') return item?.status==='empty'?'empty':'unavailable';
        const input=item.bvid;
        if (!valid(input)) return 'unsupported';
        const claim=budget.claim(receipt.ticket,input);
        if (claim!=='ok') return claim==='seen'?'seen':'unavailable';
        check();
        clip=await capture({input,signal:granted,check});
        check();
        if (!Buffer.isBuffer(clip?.buffer) || clip.buffer.length<32 || clip.buffer.length>6*1024*1024 ||
            clip.buffer.toString('latin1',4,8)!=='ftyp') return 'unsupported';
        const observation=await observe({buffer:clip.buffer,signal:granted});
        check();
        return typeof observation==='string' && observation.trim() && observation.length<=2048 &&
          !/UNAVAILABLE/i.test(observation) ? 'observed':'unavailable';
      } catch (error) {
        suspend(error?.code);
        suspend(error?.status);
        return 'unavailable';
      } finally {
        if (Buffer.isBuffer(clip?.buffer)) clip.buffer.fill(0);
      }
    });
    if (timeout.aborted && job.status==='cancelled') return 'timeout';
    return job.status==='ok'?job.value:job.status;
  }
  return Object.freeze({
    async tick() {
      let decision;
      try {decision=result(await run());} catch {decision=result('failed');}
      counts[decision.status]=(counts[decision.status]??0)+1;
      return decision;
    },
    stats:()=>Object.freeze({held,counts:{...counts},lane:lane.stats()}),
    stop:()=>lane.stop()
  });
}
