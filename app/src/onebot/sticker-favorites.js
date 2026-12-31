import { mergePartialSnapshot } from '../local/sticker-reliability.js';
import { mergeStickerLibrary, STICKER_SYNC_LIMIT } from './stickers.js';
import { StickerReadQueue, stickerCall } from './sticker-work.js';

// 只允许本次响应中确实出现的 ID/哈希用作回执证据。合并后的索引仍含历史和本地条目。
const snapshot = Symbol('remote favorites');
function scalarId(id) {
  return Number.isSafeInteger(id) && id > 0 ? String(id)
    : typeof id === 'string' && id.trim() !== '0' ? id.trim() : '';
}
const remoteId = item => scalarId(item?.emoji_id ?? item?.resId ?? item?.id);
function receiptId(res) {
  const direct = res?.emoji_id;
  const nested = res?.data?.emoji_id;
  if (direct != null && nested != null && scalarId(direct) !== scalarId(nested)) return '';
  return scalarId(direct ?? nested ?? res?.resId);
}
const hashOf = item => String(item?.md5 || '').trim().toUpperCase();

async function fetchList(bot, signal, timeout, count) {
  const data = await stickerCall(signal, timeout,
    combined => bot.call('fetch_custom_face_detail', { count }, timeout, combined));
  return Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : null);
}

// 连接换代时整个读队列随缓存一起更换。旧代的 finally 不会清掉新队尾。
export class StickerFavorites {
  #sync = new StickerReadQueue();
  #capacity = new StickerReadQueue();

  constructor({ generation, account }) {
    this.generation = generation;
    this.account = account;
  }

  async sync(manager, scope, force) {
    const local = () => ({ entries: manager.entries, fromCache: true });
    try {
      manager.assertStorageWritable();
      if (!force && this.syncedAt != null && Date.now() - this.syncedAt < 60000) return local();
      const result = await this.#sync.run(scope, force, async batch => {
        // 固定同步上限，与提示词展示条数无关。列表不完整时保留历史备注和使用次数。
        const list = await fetchList(manager.onebot, batch.signal, 15000, STICKER_SYNC_LIMIT);
        if (!list) throw new Error('fetch_custom_face_detail 返回 data 不是数组');
        if (!batch.current()) return null;
        const next = mergePartialSnapshot(manager.entries, list, mergeStickerLibrary);
        if (!batch.current()) return null;
        manager.saveEntries(next);
        this.syncedAt = Date.now();
        const result = { entries: manager.entries, fromCache: false };
        return Object.defineProperty(result, snapshot, { value: list });
      });
      return result || local();
    } catch (error) {
      return { ...local(), error: String(error?.message ?? error) };
    }
  }

  async full(bot, scope) {
    const now = Date.now();
    if (this.checkedAt != null && now - this.checkedAt < 600000) return this.count >= 500;
    if (typeof bot?.call !== 'function' || (this.failAt != null && now - this.failAt < 60000)) return false;
    try {
      return await this.#capacity.run(scope, false, async batch => {
        try {
          const list = await fetchList(bot, batch.signal, 30000, 500);
          if (!list || !batch.current()) return false;
          this.checkedAt = now;
          this.count = list.length;
          return this.count >= 500;
        } catch {
          if (batch.current()) this.failAt = now;
          return false;
        }
      });
    } catch (error) {
      if (!scope.current()) return false;
      throw error;
    }
  }
}

export async function saveFavorite(manager, scope, key, { url, note, verdict }, canSubmit, onSubmit, setMd5) {
  const hash = verdict.contentMd5;
  const refresh = async () => {
    if (!scope.current()) return [];
    const synced = await stickerCall(scope.signal, 0, () => manager.sync(true, scope));
    return scope.current() ? synced?.[snapshot] || [] : [];
  };
  const receipt = await manager.collectionReceipts.run(key,
    async () => {
      // 已提交的写入独立等回执。撤回或停接时不提前将未决写入误判为失败。
      const res = await stickerCall(scope.deadlineSignal, 60000, signal => {
        onSubmit();
        return manager.onebot.call('add_custom_face', { file: url }, 60000, signal);
      });
      return receiptId(res);
    },
    async () => remoteId((await refresh()).find(item => hashOf(item) === hash)),
    async id => {
      const list = await refresh();
      if (!scope.current()) return;
      const matches = list.filter(item => remoteId(item) === id);
      const entry = manager.peek(id);
      if (!matches.length || matches.some(item => hashOf(item) && hashOf(item) !== hash)
          || entry?.id !== id || entry.source !== 'qq' || (hashOf(entry) && hashOf(entry) !== hash)) {
        throw new Error('Remote success, local index not ready');
      }
      if (note !== undefined) manager.note(id, { note });
      if (scope.current()) setMd5(id, hash);
      if (scope.current()) manager.visualIndex.save(manager.peek(id), manager.judgedImages.get(verdict)?.signature);
    },
    canSubmit, scope);
  if (!receipt.emojiId || !scope.current()) return { state: receipt.state, entry: null };
  const entry = manager.peek(receipt.emojiId) || { id: receipt.emojiId, source: 'qq' };
  return { state: receipt.state, entry: { ...entry, collectionState: receipt.state } };
}
