import { addAbortListener } from 'node:events';
import { latencyHistogram } from '../core/latency-histogram.js';
import { isMediaRecall } from '../core/media-reads.js';
import { isMediaStopped } from '../core/media-lifecycle.js';

// Only finite, process-local counters. No exception, source, signal, callback or
// account goes into the snapshot or survives a watch in the stage tracker.
const zero = names => Object.fromEntries(names.split(' ').map(key => [key, 0]));
const counters = {
  entered:0, active:0, ended:0, usageUnknown:0,
  outcomes:zero('ok busy denied policyChanged duplicate cooldown budget ticketUnavailable tooLong tooLarge ' +
    'downloadTimeout downloadFailed recognitionTimeout unsupported upstream accounting recognitionFailed ' +
    'recalled sourceInvalid cancelled draining deadline failed'),
  tickets:zero('ok duplicate cooldown budget unavailable'),
  download:zero('ok tooLong tooLarge timeout failed interrupted'),
  recognition:zero('ok timeout unsupported upstream accounting failed interrupted'),
  interruptions:zero('entry ticket download recognition')
};
const histograms = Object.fromEntries(['total','ticket','download','recognition']
  .map(stage => [stage, latencyHistogram()]));
const inFlight = new WeakMap();

export function videoStats() {
  const latency = {};
  for (const [stage, histogram] of Object.entries(histograms)) {
    const snapshot = histogram.snapshot();
    latency[stage] = { ...snapshot, count:snapshot.buckets.reduce((sum,n) => sum+n,0) };
  }
  return { ...structuredClone(counters), latency };
}

function now() {
  try { return performance.now(); }
  catch { return NaN; }
}

function time(stage, start) {
  const elapsed = now() - start;
  try { histograms[stage].add(Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0); }
  catch { /* Never interfere with the media operation. */ }
}

function field(input, key) {
  try { return Object.getOwnPropertyDescriptor(input, key)?.value; }
  catch { return undefined; }
}

function interrupt(state, reason) {
  if (!state.first) {
    state.first = reason;
    state.interruptedAt = state.stage;
  }
}

function classify(state, reason, agent, external) {
  if (state.first) return;
  if (isMediaRecall(reason)) interrupt(state, 'recalled');
  else if (field(reason,'code') === 'DELIVERY_CANCELLED') interrupt(state, 'sourceInvalid');
  else if (isMediaStopped(reason) || (external && field(agent,'draining') === true)) interrupt(state, 'draining');
  else if (external) interrupt(state, 'cancelled');
}

const noop = () => {};
function listen(signal, onAbort) {
  try {
    if (signal.aborted) {
      onAbort();
      return noop;
    }
    const listener = addAbortListener(signal,onAbort);
    return () => {
      try { listener[Symbol.dispose](); }
      catch { /* best-effort observer cleanup */ }
    };
  } catch { return noop; }
}

// This helper only accepts events produced locally by the acquisition/ACP
// layers. Never infer a download timeout from an exception name or message.
export function noteVideoFault(signal, kind) {
  const state = inFlight.get(signal);
  if (!state?.open) return;
  if (state.stage === 'download') {
    if (kind === 'timeout') interrupt(state, 'downloadTimeout');
    if (kind === 'draining') interrupt(state, 'draining');
  }
  if (state.stage === 'recognition' && kind === 'timeout') interrupt(state, 'recognitionTimeout');
}

export function observeDownloadLimit(signal, linked, limit) {
  const state = inFlight.get(signal);
  if (!state || !linked) return noop;
  inFlight.set(linked, state);
  const drop = listen(linked, () => {
    if (limit.aborted && linked.reason === limit.reason) noteVideoFault(signal,'timeout');
  });
  return () => { inFlight.delete(linked); drop(); };
}

function resultOf(stage, code, first) {
  if (first === 'downloadTimeout') return ['timeout',first];
  if (first === 'recognitionTimeout') return ['timeout',first];
  if (first) return ['interrupted',first];
  if (code === 'ok') return ['ok','ok'];
  if (stage === 'download') {
    if (code === 'too_long') return ['tooLong','tooLong'];
    if (code === 'too_large') return ['tooLarge','tooLarge'];
    return ['failed','downloadFailed'];
  }
  if (code === 'timeout') return ['timeout','recognitionTimeout'];
  if (code === 'unsupported' || code === 'accounting') return [code,code];
  if (code === 'paused' || code === 'upstream') return ['upstream','upstream'];
  return ['failed','recognitionFailed'];
}

export function startVideoWatch() {
  const start = now();
  const state = { stage:'entry', first:null, open:false, outcome:'failed' };
  let since, done = false;
  counters.entered++;
  counters.active++;

  function settle(code) {
    if (!state.open || done) return;
    state.open = false;
    const stage = state.stage;
    if (stage === 'ticket') {
      const key = ['ok','duplicate','cooldown','budget'].includes(code) ? code : 'unavailable';
      counters.tickets[key]++;
      state.outcome = key === 'unavailable' ? 'ticketUnavailable' : key;
    } else {
      const [key, outcome] = resultOf(stage,code,state.first);
      counters[stage][key]++;
      state.outcome = outcome;
    }
    time(stage,since);
  }

  return {
    bind(limited, deadline, agent) {
      inFlight.set(limited,state);
      const drop = listen(limited, () => {
        if (deadline.aborted && deadline.reason === limited.reason) interrupt(state,'deadline');
        else classify(state,limited.reason,agent,true);
      });
      return () => {
        inFlight.delete(limited);
        drop();
      };
    },
    begin(stage) {
      state.stage = stage;
      state.open = true;
      since = now();
    },
    settle,
    busy() { state.outcome = 'busy'; },
    blocked(agent) {
      interrupt(state, field(agent,'draining') === true ? 'draining'
        : state.stage === 'entry' ? 'denied' : 'policyChanged');
    },
    source(error) {
      classify(state,error,null,false);
    },
    fault(error, agent, signal) {
      try {
        if (signal?.aborted) classify(state,signal.reason,agent,true);
      } catch { /* Telemetry never masks the original signal failure. */ }
      classify(state,error,agent,false);
      if (state.open && state.stage === 'recognition') {
        const code = field(error,'code');
        if (['timeout','paused','upstream','accounting','unsupported'].includes(code))
          state.fault = code;
      }
    },
    finish(unknown) {
      if (done) return;
      settle(state.fault);
      done = true;
      const outcome = state.first || state.outcome;
      if (['recalled','sourceInvalid','cancelled','draining','deadline'].includes(outcome))
        counters.interruptions[state.interruptedAt]++;
      if (unknown) counters.usageUnknown++;
      counters.outcomes[outcome]++;
      counters.active--;
      counters.ended++;
      time('total',start);
    }
  };
}
