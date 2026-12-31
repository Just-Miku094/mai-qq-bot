// 入站来源的生命期止于撤回/停服，已发出的 QQ 请求另外等到断线或剩余宽限。
import { captureOwnership } from './event-ownership.js';

function combine(...signals) {
  const list = [...new Set(signals.filter(Boolean))];
  return list.length > 1 ? AbortSignal.any(list) : list[0];
}

export function stickerScope(bot, input = {}) {
  const owner = captureOwnership(bot, {});
  const account = String(input.account ?? bot?.selfId ?? '');
  // 本地工具及不带连接状态的独立适配器仍可直接调用。入站提供账号时必须已核验。
  const standalone = !account && input.account == null && bot?.connected == null && bot?.verifiedSelfId == null;
  const deadlineSignal = combine(owner?.signal, input.deadlineSignal);
  const signal = combine(deadlineSignal, input.signal);
  const current = () => !signal?.aborted && (owner ? owner.current() : standalone)
    && String(bot?.selfId ?? '') === account && (!input.current || input.current());
  return { account, generation: owner?.signal ?? account, current, signal, deadlineSignal };
}

// 外部调用可能抛错、拒绝或完全不理会 signal。先装监听再启动，迟到拒绝仍由本次调用接收。
export function stickerCall(parent, ms, start) {
  return new Promise((resolve, reject) => {
    parent?.throwIfAborted();
    const timer = ms ? new AbortController() : null;
    const signal = combine(parent, timer?.signal);
    const id = timer && setTimeout(() => timer.abort(new DOMException('Sticker timeout', 'TimeoutError')), ms);
    id?.unref?.();
    function cleanup() {
      if (id) clearTimeout(id);
      signal?.removeEventListener('abort', abort);
    }
    function abort() {
      cleanup();
      reject(signal.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
    try {
      Promise.resolve(start(signal)).then(
        data => { cleanup(); resolve(data); },
        error => { cleanup(); reject(error); }
      );
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export function stickerDelay(signal, ms) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    timer.unref?.();
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

// 每个队列只属于同一连接代次。普通读可合流，强刷一定排在之前的请求之后。
// 单个调用者取消只释放自己的等待，最后一个离开才中止底层工作。
export class StickerReadQueue {
  #tail = null;

  run(scope, force, read) {
    if (!scope.current()) return Promise.resolve(null);
    const prev = this.#tail;
    const create = !prev || force || !prev.current();
    const batch = create ? this.#batch() : prev;
    const participant = { current: scope.current };
    batch.waiters.add(participant);
    const leave = () => {
      scope.signal?.removeEventListener('abort', leave);
      batch.waiters.delete(participant);
      if (!batch.waiters.size) batch.controller.abort();
    };
    scope.signal?.addEventListener('abort', leave, { once: true });
    if (create) {
      this.#tail = batch;
      const start = () => batch.current() ? read(batch) : null;
      // 被取消的强刷仍保留顺序，不能让后来的请求越过更早的在途写入。
      const task = prev ? prev.task.then(start, start) : Promise.resolve().then(start);
      batch.task = task.finally(() => {
        if (this.#tail === batch) this.#tail = null;
      });
      batch.task.catch(() => {});
    }
    return stickerCall(scope.signal, 0, () => batch.task).finally(leave);
  }

  #batch() {
    const controller = new AbortController();
    const waiters = new Set();
    const current = () => !controller.signal.aborted && [...waiters].some(waiter => waiter.current());
    return { controller, signal: controller.signal, current, waiters };
  }
}
