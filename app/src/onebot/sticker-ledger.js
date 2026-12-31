import fs from 'node:fs';
import path from 'node:path';

const today = () => new Date().toISOString().slice(0, 10);

// 出现次数属于账号和会话，自动收藏的 UTC 日额度仍然全局共享。
export class StickerLedger {
  constructor(dir) {
    this.file = path.join(dir, 'sticker-sightings.json');
  }

  #read() {
    if (this.db && Date.now() - this.readAt < 30000) return this.db;
    let db;
    try {
      db = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!db || typeof db !== 'object' || Array.isArray(db)) throw new Error('收藏日账格式异常');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      db = {};
    }
    if (!db.items || typeof db.items !== 'object') db.items = {};
    this.readAt = Date.now();
    this.db = db;
    return db;
  }

  #commit(next) {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flush: true });
      fs.renameSync(tmp, this.file);
      this.readAt = Date.now();
      this.db = next;
      this.dirty = false;
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 保留原错误 */ }
    }
  }

  flush() {
    if (!this.dirty) return;
    try { this.#commit(this.db); } catch { /* 普通观察尽力写回，日账预留必须落盘 */ }
  }

  /** 记一次"这张图在这个会话出现过"，返回累计次数。 */
  observe(account, chatKey, key, mid, min) {
    const db = this.#read();
    // 旧键没有账号，保留原记录供回退使用，不把它当作任何新账号的证据。
    const id = JSON.stringify([account, chatKey, key]);
    const now = Date.now();
    const TTL = 7 * 86400000;
    // Unified collection policy v5: only distinct platform messages count.
    // Legacy counters cannot prove distinct observations, so rebuild them conservatively.
    const cur = db.items[id]?.version === 2 ? db.items[id] : { version: 2, events: [] };
    cur.events = (Array.isArray(cur.events) ? cur.events : [])
      .filter(e => now - Number(e?.at || 0) < TTL);
    if (cur.events.some(e => e.mid === mid)) return { seen: cur.events.length, fresh: false };
    cur.events = cur.events.slice(1 - Math.max(32, min));
    cur.events.push({ mid, at: now });
    this.dirty = true;
    cur.n = cur.events.length;
    cur.at = now;
    db.items[id] = cur;
    // 过期清理 + 硬上限（只留最近的 3000 条）
    const keys = Object.keys(db.items);
    if (keys.length > 4000) {
      for (const k of keys) {
        if (now - Number(db.items[k]?.at || 0) > TTL) delete db.items[k];
      }
      const left = Object.keys(db.items);
      if (left.length > 3000) {
        left.sort((a, b) => Number(db.items[b]?.at || 0) - Number(db.items[a]?.at || 0));
        for (const k of left.slice(3000)) delete db.items[k];
      }
    }
    return { seen: cur.n, fresh: true };
  }

  available(max) {
    const db = this.#read();
    return db.day !== today() || Number(db.dayCount || 0) < Math.max(1, Number(max) || 6);
  }

  reserve() {
    const db = this.#read();
    const day = today();
    const used = db.day === day ? Number(db.dayCount || 0) : 0;
    this.#commit({ ...db, day, dayCount: used + 1 });
    return () => {
      const latest = this.#read();
      if (latest.day !== day) return;
      this.#commit({ ...latest, dayCount: Math.max(0, Number(latest.dayCount || 0) - 1) });
    };
  }
}
