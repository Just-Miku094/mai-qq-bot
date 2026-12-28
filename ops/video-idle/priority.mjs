import { addAbortListener } from 'node:events';

// A caller can stop waiting immediately. The physical slot belongs to the
// adapter until its promise settles, including cleanup and accounting.
export function createWatchLane() {
  let active = null;
  let waiting = null;
  let stopped = false;
  const drained = Promise.withResolvers();

  function report(job, result) {
    if (job.reported) return;
    job.reported = true;
    job.listener[Symbol.dispose]();
    job.answer.resolve(result);
  }

  function cancel(job, status) {
    if (!job || job.reported) return;
    if (waiting === job) waiting = null;
    report(job, { status });
    // Never forward a caller's abort reason (it can contain credentials).
    job.controller.abort();
  }

  async function run(job) {
    active = job;
    const { task, controller } = job;
    try {
      const value = await task(controller.signal);
      report(job, { status: 'ok', value });
    } catch {
      report(job, { status: 'failed' });
    } finally {
      active = null;
      if (stopped) drained.resolve();
      else if (waiting) {
        const next = waiting;
        waiting = null;
        if (next.signal.aborted) cancel(next, 'cancelled');
        else void run(next);
      }
    }
  }

  function submit(kind, signal, task) {
    if (stopped) return Promise.resolve({ status: 'stopped' });
    if (!(signal instanceof AbortSignal) || typeof task !== 'function')
      return Promise.resolve({ status: 'failed' });
    if (signal.aborted) return Promise.resolve({ status: 'cancelled' });
    if (waiting || (active && (kind === 'background' || active.kind === 'foreground')))
      return Promise.resolve({ status: 'busy' });

    const job = { kind, signal, task, controller: new AbortController(), answer: Promise.withResolvers() };
    job.listener = addAbortListener(signal, () => cancel(job, 'cancelled'));
    if (active) {
      // Publish the waiter before issuing abort: abort callbacks may reenter.
      waiting = job;
      cancel(active, 'preempted');
    } else void run(job);
    return job.answer.promise;
  }

  function stop() {
    stopped = true;
    cancel(waiting, 'stopped');
    cancel(active, 'stopped');
    if (!active) drained.resolve();
    return drained.promise;
  }

  return Object.freeze({
    foreground: (signal, task) => submit('foreground', signal, task),
    background: (signal, task) => submit('background', signal, task),
    stop,
    stats: () => Object.freeze({ active: active?.kind ?? 'idle', waiting: !!waiting, stopped })
  });
}
