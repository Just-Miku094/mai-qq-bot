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
    this.records[key] = { ...record, at: Date.now() };
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(this.file), {recursive:true});
    fs.writeFileSync(temp, JSON.stringify({version:1,records:this.records}), {mode:0o600});
    fs.renameSync(temp, this.file);
  }
  hasIntent(key) {
    const record = this.records[key];
    return !!record && record.state !== 'rejected';
  }
  run(key, add, reconcile, finish, canSubmit = () => true) {
    const work = async () => {
      let record = this.records[key];
      if (record && ['pending','unknown'].includes(record.state)) {
        const found = await reconcile();
        if (!found) return {state:'unknown',pending:true};
        record = {state:'added',emojiId:found}; this.save(key,record);
      }
      if (!record || record.state === 'rejected') {
        // Check again after waiting in the queue. A cancelled action has no external effect.
        if (!canSubmit()) return {state:'cancelled'};
        // Persist intent before external write. Crash after submission is never retried blindly.
        this.save(key,{state:'pending'});
        try {
          const emojiId = await add();
          if (!emojiId) throw new Error('Remote add returned no receipt');
          record = {state:'added',emojiId}; this.save(key,record);
        } catch (e) {
          this.save(key,{state:'unknown'});
          return {state:'unknown',pending:true};
        }
      }
      if (record.state === 'complete') return record;
      try {
        await finish(record.emojiId);
        record = {...record,state:'complete'};
      } catch { record = {...record,state:'partial'}; }
      this.save(key,record); return record;
    };
    const task = this.tail.then(work,work);this.tail = task.catch(()=>{});return task;
  }
}
