import { randomWakeDelay } from './turn-policy.js';

// 一个聊天最多持有一批。定时触发、手动接管和撤销都经过 take，
// 不把上批的直呼优先级、等待会话或概率判定留给下批。
export class WakeScheduler {
  #batches = new Map();

  get size() { return this.#batches.size; }
  has(key) { return this.#batches.has(key); }

  drain() {
    return Array.from(this.#batches.keys(), (key) => this.take(key));
  }

  get firstPendingAt() {
    return new Map(Array.from(this.#batches, ([key, batch]) => [key, batch.queuedAt]));
  }

  take(key) {
    const batch = this.#batches.get(key);
    if (!batch) return null;
    this.#batches.delete(key);
    clearTimeout(batch.timer);
    const { queuedAt, waitingSessionId, pendingRoll } = batch;
    return { queuedAt, waitingSessionId, pendingRoll };
  }

  schedule(key, { config, random, delay, direct, preview, dispatch }) {
    const previous = this.#batches.get(key);
    // 普通消息不能把直接互动的短窗口重新延长。
    if (previous?.direct && !direct) return;
    const now = Date.now();
    const queuedAt = previous?.queuedAt ?? now;
    const limit = Math.min(20000, Math.max(100, Number(config.maxBatchWaitMs) || 20000));
    const requested = delay ?? randomWakeDelay(config, random);
    const ms = Math.max(0, Math.min(requested, queuedAt + limit - now));
    const batch = {
      queuedAt, direct, timer: null,
      waitingSessionId: previous?.waitingSessionId ?? null,
      pendingRoll: previous?.pendingRoll ?? null
    };
    if (previous) clearTimeout(previous.timer);
    this.#batches.set(key, batch);
    try {
      if (ms > 0 && preview) {
        batch.pendingRoll = { roll: random() * 100, at: Date.now() };
        preview(batch, ms);
      }
      // 预判会同步广播事件。监听器可能已经暂停或换了一批。
      if (this.#batches.get(key) !== batch) return;
      batch.timer = setTimeout(() => {
        if (this.#batches.get(key) === batch) dispatch(this.take(key));
      }, ms);
      return true;
    } catch (error) {
      // 只允许调用方清理本次排程，不能撤销监听器刚排的新批次。
      if (this.#batches.get(key) === batch) throw error;
    }
  }
}
