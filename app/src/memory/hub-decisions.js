// 只保存当前会话对一组证据的选择。新证据会使旧选择失效，人物文件和历史记录原样保留。
import { impressionClaim } from './hub-claims.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const hash = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const canonical = (s) => String(s || '').normalize('NFC').trim().replace(/\s+/gu, ' ').replace(/[。.]$/u, '');

export function projectImpressions(chatKey, userId, entries, decisions) {
  const unique = new Map();
  for (const entry of entries) {
    const key = canonical(entry.content);
    if (!key) continue;
    const at = Number(entry.lastObservedAt || entry.createdAt) || 0;
    const prev = unique.get(key);
    if (!prev) unique.set(key, { key, entry, at, copies: 1 });
    else {
      prev.copies += 1;
      if (at > prev.at) Object.assign(prev, { entry, at });
    }
  }
  const groups = new Map();
  for (const candidate of unique.values()) {
    const parsed = impressionClaim(String(candidate.entry.content));
    if (!parsed) continue;
    const group = groups.get(parsed.slot) || [];
    group.push({ ...candidate, value: parsed.value });
    groups.set(parsed.slot, group);
  }
  const excluded = new Set();
  const conflicts = [];
  for (const [slot, group] of groups) {
    if (new Set(group.map((c) => c.value)).size < 2) continue;
    const variants = group.map((c) => ({
      id: hash(chatKey, userId, c.key, c.at, c.copies, c.entry.createdAt, [...(c.entry.sourceChatKeys || [])].sort()),
      content: c.entry.content, at: c.at, value: c.value
    })).sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
    const id = hash(chatKey, userId, variants.map((v) => v.id));
    const choice = variants.find((v) => v.id === decisions[id]);
    const selected = choice?.id || '';
    if (choice) {
      for (const v of variants) if (v.value !== choice.value) excluded.add(canonical(v.content));
    }
    conflicts.push({ id, slot, userId: String(userId), selected, variants });
  }
  return {
    conflicts,
    duplicates: [...unique.values()].reduce((n, item) => n + item.copies - 1, 0),
    kept: [...unique.values()].filter((item) => !excluded.has(item.key))
  };
}

export class HubDecisions {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'memory', 'hub-decisions.json');
  }

  read() {
    let text;
    try { text = fs.readFileSync(this.file, 'utf8'); }
    catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
    const data = JSON.parse(text);
    const valid = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
    if (data?.version !== 1 || !data.items || typeof data.items !== 'object' || Array.isArray(data.items)
        || !Object.entries(data.items).every(([k, v]) => valid(k) && valid(v))) {
      throw new Error('记忆选择文件格式异常，已停止写入');
    }
    return data.items;
  }

  save(items) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }), { flag: 'wx', mode: 0o600, flush: true });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, this.file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
}
