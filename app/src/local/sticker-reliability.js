// [native-autonomy] Maintained directly in /mnt/data/qq-agent/app git repo.
// Administrator-owned policy module, contract 1. No plugin execution or timers.
import fs from 'node:fs';
import path from 'node:path';
export const CONTRACT_VERSION = 1;
export function mergePartialSnapshot(existing, fetched, merge) {
  // Bounded OneBot lists never prove remote deletion. Preserve absent metadata.
  const merged = merge(existing, fetched);
  const ids = new Set(fetched.map(x => String(x.emoji_id || x.resId || x.id || '')));
  const hashes = new Set(fetched.map(x => String(x.md5 || '').toUpperCase()).filter(Boolean));
  const result = new Map(merged.map(x => [x.id, x]));
  for (const old of existing) {
    const migrated = old.md5 && hashes.has(String(old.md5).toUpperCase());
    if (!ids.has(old.id) && !migrated) result.set(old.id, { ...old });
  }
  return [...result.values()];
}
export class CollectionReceipts {
  constructor(dir) {
    this.file = path.join(dir, 'sticker-collection-receipts.json');
    this.tail = Promise.resolve();
    try { this.records = JSON.parse(fs.readFileSync(this.file, 'utf8')).records || {}; }
    catch (e) { if (e.code !== 'ENOENT') throw e; this.records = {}; }
  }
  save(key, record) {
    const records = { ...this.records, [key]: { ...record, at: Date.now() } };
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(this.file), {recursive:true});
    try {
      fs.writeFileSync(temp, JSON.stringify({version:1, records}), {mode:0o600, flush:true});
      fs.renameSync(temp, this.file);
      this.records = records;
    } finally {
      try { fs.rmSync(temp, { force: true }); } catch { /* keep original failure */ }
    }
  }
  needsFinish(key) {
    return ['pending', 'unknown', 'added', 'partial'].includes(this.records[key]?.state);
  }
  hasIntent(key) {
    const record = this.records[key];
    return !!record && record.state !== 'rejected';
  }
  run(key, add, reconcile, finish, canSubmit = () => true, { current: valid, signal } = {}) {
    const current = () => !signal?.aborted && (!valid || valid());
    const cancelled = { state: 'cancelled' };
    if (!current()) return Promise.resolve(cancelled);
    const work = async () => {
      if (!current()) return cancelled;
      let record = this.records[key];
      if (record && ['pending','unknown'].includes(record.state)) {
        let found;
        try { found = await reconcile(); }
        catch (error) {
          if (!current()) return cancelled;
          throw error;
        }
        if (!current()) return cancelled;
        if (!found) return {state:'unknown',pending:true};
        record = {state:'added',emojiId:found};
        this.save(key,record);
      }
      if (!record || record.state === 'rejected') {
        if (!current() || !canSubmit()) return cancelled;
        // Persist intent first. Cancellation on the far side of this write is still pre-submit.
        this.save(key,{state:'pending'});
        if (!current() || !canSubmit()) {
          this.save(key,{state:'rejected'});
          return cancelled;
        }
        let emojiId;
        try {
          emojiId = await add();
          if (!emojiId) throw new Error('Remote add returned no receipt');
        } catch (error) {
          // retcode 1 may mean accepted asynchronously, even if the adapter flags failure.
          if (error?.outcome === 'failed' && error.action === 'add_custom_face' && Number(error.retcode) !== 1) {
            this.save(key,{state:'rejected'});
            return {state:'rejected'};
          }
          this.save(key,{state:'unknown'});
          return {state:'unknown',pending:true};
        }
        // If this write fails, the original pending record still prevents a second submission.
        record = {state:'added',emojiId};
        this.save(key,record);
      }
      if (record.state === 'complete' || !current()) return record;
      if (!['added','partial'].includes(record.state)) return {state:'unknown',pending:true};
      try {
        await finish(record.emojiId);
        if (!current()) return record;
        record = {...record,state:'complete'};
      } catch {
        if (!current()) return record;
        record = {...record,state:'partial'};
      }
      this.save(key,record);
      return record;
    };
    // Drop a cancelled waiter immediately without unlinking the work ahead of it.
    // Once dequeued the caller waits for the actual result, including submitted receipts.
    const waiter = Promise.withResolvers();
    const cancel = () => waiter.resolve(cancelled);
    signal?.addEventListener('abort', cancel, {once:true});
    const start = () => {
      signal?.removeEventListener('abort', cancel);
      return signal?.aborted ? cancelled : work();
    };
    const task = this.tail.then(start, start);
    this.tail = task.then(waiter.resolve, waiter.reject);
    return waiter.promise;
  }
}
