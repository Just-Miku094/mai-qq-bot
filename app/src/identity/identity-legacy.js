import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../core/config.js';
import { cleanMemory, normalizeUin } from './identity-views.js';

function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function chatKeyFromName(name) {
  const match = /^(group|private)_(\d+)$/.exec(String(name || ''));
  return match ? `${match[1]}:${match[2]}` : '';
}

/**
 * 只读扫描旧版会话内印象。不会调用 MemoryStore，因其加载过程可能执行历史迁移。
 */
export function readLegacyIdentityMemories(
  dataDir = DATA_DIR,
  { allowSource = () => true } = {}
) {
  const memoryDir = path.join(dataDir, 'memory');
  const rows = [];
  let names = [];
  try { names = fs.readdirSync(memoryDir); } catch { return rows; }

  const add = (chatKey, userId, content, createdAt, sourceFile) => {
    const uin = normalizeUin(userId);
    const text = cleanMemory(content);
    if (!uin || !text || !allowSource(chatKey, uin)) return;
    rows.push({
      userId: uin,
      chatKey,
      content: text,
      observedAt: Number(createdAt) || 0,
      sourceFile: path.relative(dataDir, sourceFile)
    });
  };

  for (const name of names) {
    const full = path.join(memoryDir, name);
    let stat;
    try { stat = fs.statSync(full); } catch { continue; }

    if (stat.isDirectory()) {
      const chatKey = chatKeyFromName(name);
      if (!chatKey) continue;
      let files = [];
      try { files = fs.readdirSync(full); } catch { continue; }
      for (const filename of files) {
        if (!/^\d{1,15}\.json$/.test(filename)) continue;
        const file = path.join(full, filename);
        const raw = readJson(file);
        if (!raw) continue;
        const userId = normalizeUin(raw.userId) || filename.slice(0, -5);
        for (const impression of Array.isArray(raw.impressions) ? raw.impressions : []) {
          add(chatKey, userId, impression?.content, impression?.createdAt, file);
        }
      }
      continue;
    }

    const legacyMatch = /^(group|private)_(\d+)\.json$/.exec(name);
    if (!legacyMatch) continue;
    const chatKey = `${legacyMatch[1]}:${legacyMatch[2]}`;
    const raw = readJson(full);
    for (const impression of Array.isArray(raw?.memberImpression) ? raw.memberImpression : []) {
      add(
        chatKey,
        impression?.userId || (/^\d{1,15}$/.test(String(impression?.target || ''))
          ? impression.target
          : ''),
        impression?.content,
        impression?.createdAt,
        full
      );
    }
  }
  return rows;
}
