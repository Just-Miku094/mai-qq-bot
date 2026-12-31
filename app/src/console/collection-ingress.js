import { withMediaSources, readMediaSource } from '../core/media-reads.js';
import { getConfig } from '../core/config.js';
import { isTimeActive } from '../core/time-gate.js';
import { allowed } from './http-auth.js';

// A collection can outlive both the chat turn and the media read. Never attach
// a receipt wait to the short, independently cancelled enrichment phase.
export function createCollectionIntake({ store, stickers, log }) {
  const tasks = new Set();
  let deadline = new AbortController();

  function start({ chatKey, kind, id, stored, receipt, round }) {
    if (!receipt?.current() || !stickers?.autoCollect || !stored?.mid || stored.self) return;
    const { owner } = receipt;
    const deadlineSignal = AbortSignal.any([deadline.signal, owner.signal]);
    const cancel = round ? AbortSignal.any([receipt.signal, round.signal]) : receipt.signal;
    const current = () => {
      if (deadlineSignal.aborted || cancel.aborted || !receipt.current() || (round && !round.current())) return false;
      try {
        const cfg = getConfig();
        if (!allowed(kind, id, cfg) || !isTimeActive(chatKey)
          || (kind === 'group' && (cfg.blocklist?.[id] || []).map(String).includes(stored.senderId))) return false;
        const row = store.findByMid(chatKey, stored.mid);
        return !!row && row.id === stored.id && row.chatKey === chatKey && row.mid === stored.mid
          && row.senderId === stored.senderId && !row.self && row.eventKind === 'message';
      } catch { return false; }
    };
    const done = Promise.withResolvers();
    tasks.add(done.promise);
    // withMediaSources listens for the durable recall before notification de-dup.
    // Track the actual source only, not a different message quoted in the caption.
    const origin = { id: stored.id, mid: stored.mid };
    withMediaSources({ store, chatKey, signal: cancel }, [origin], async signal => {
      const valid = () => !signal.aborted && current();
      if (!valid()) return;
      await readMediaSource(deadlineSignal, () => stickers.autoCollect(chatKey, stored, {
        account: owner.account, signal, current: valid, deadlineSignal
      }));
    }).then(finish, () => {
      finish();
      if (!cancel.aborted && !deadlineSignal.aborted && current()) {
        try { log('[sticker] 自动收藏失败'); } catch { /* logging must not break intake */ }
      }
    });
    function finish() {
      tasks.delete(done.promise);
      done.resolve();
    }
  }
  return {
    tasks, start,
    expire() { deadline.abort(); },
    resume() { if (deadline.signal.aborted) deadline = new AbortController(); }
  };
}
