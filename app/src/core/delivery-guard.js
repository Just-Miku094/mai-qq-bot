import { projectionValid } from '../living-memory/fact-source.js';
import { quotedMediaMid } from './media-reads.js';
import { isBlockedSender } from './blocklist.js';

function hidden(row, chatKey) {
  return row?.eventKind === 'recalled'
    || Boolean(row && !row.self && isBlockedSender(chatKey, row.senderId));
}

// 引用使用平台消息号。原始输入用会话内主键复查，避免把两个编号空间混在一起。
export function unavailableTarget(store, chatKey, mid) {
  if (mid == null || mid === '') return false;
  const row = store.deliverySource ? store.deliverySource(chatKey, mid, true) : store.findByMid?.(chatKey, mid);
  return hidden(row, chatKey);
}

export function createDeliveryGuard({ store, chatKey, triggerEntries, session, midRunGuard, mediaSources, projectionRefs }) {
  let cancellation = null;
  const stop = (invalidIds, cause) => {
    cancellation = Object.assign(new Error(cause ? '无法确认原消息状态，已停止发送' : '原消息已撤回或不可见，已停止发送'), {
      code: 'DELIVERY_CANCELLED', invalidIds, cause
    });
    return false;
  };
  const current = (replyToMessageId) => {
    if (cancellation) return false;
    try {
      const invalid = [];
      for (const entry of triggerEntries || []) {
        if (entry.self || entry.id == null) continue;
        const row = store.deliverySource ? store.deliverySource(chatKey, entry.id) : store.getMessage?.(chatKey, entry.id);
        const quoted = quotedMediaMid(entry);
        if (hidden(row || entry, chatKey) || unavailableTarget(store, chatKey, quoted)
          || (store.deliverySource && (row?.state !== 'leased' || row.lease_id !== session.leaseId))
          || (!row && store.getMessage)) invalid.push(entry.id);
      }
      if (invalid.length || unavailableTarget(store, chatKey, replyToMessageId)) return stop(invalid);
      if (!projectionValid(store, chatKey, projectionRefs)) return stop([]);
      for (const mid of mediaSources || []) {
        // A historical dependency was present when this turn was built.
        // A missing row must fail closed, just like an explicit recall.
        if (store.deliverySource) {
          const source = store.deliverySource(chatKey, mid, true);
          if (!source || hidden(source, chatKey)) return stop([]);
        } else if (unavailableTarget(store, chatKey, mid)) return stop([]);
      }
      return true;
    } catch (error) {
      // 附言检查失败不能覆盖已成功的语音回执。
      return stop([], error);
    }
  };
  return {
    current,
    beforeDelivery(replyToMessageId) {
      try {
        return current(replyToMessageId) && midRunGuard.beforeDelivery();
      } catch (error) {
        return stop([], error);
      }
    },
    assertCurrent(replyToMessageId) {
      if (!current(replyToMessageId)) throw cancellation;
    }
  };
}
