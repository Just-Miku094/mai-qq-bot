// 按单文件 (mtimeMs, size) 记忆化会话用量摘要（2026-12-10）：
// 彻底消灭每次新增 1 份会话文件就同步重读 + JSON.parse 300MB+ 历史留档造成的 2.2s 主线程卡死。
// 每个留档文件仅在 RAM 缓存 ~300 字节提取结果，mtimeMs/size 一变立即失效重读，绝不返回脏数据。

const MAX_MEMO_FILES = 5000;
const fileUsageMemo = new Map();

/**
 * 读取或命中单份会话留档的用量摘要。
 * 返回 { started, webSearchCount, toolCounts, usageRows } 或 null。
 */
export function extractMemoizedSessionUsage(filePath, stat, { readSessionFile, usageRowsForSession }) {
  if (!filePath || !stat) return null;
  const mtimeMs = Number(stat.mtimeMs) || 0;
  const size = Number(stat.size) || 0;

  const cached = fileUsageMemo.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached;
  }

  const s = readSessionFile(filePath);
  if (!s) return null;
  const started = Number(s.startedAt) || 0;
  if (!started) return null;

  const webSearchCount = Number(s.webSearchCount) || 0;
  const toolCounts = Object.create(null);
  for (const m of (s.messages || [])) {
    const name = m && m.toolCall && m.toolCall.name;
    if (name) {
      const key = String(name);
      toolCounts[key] = (toolCounts[key] || 0) + 1;
    }
  }
  const usageRows = usageRowsForSession(s);

  const entry = {
    mtimeMs,
    size,
    started,
    webSearchCount,
    toolCounts,
    usageRows
  };
  fileUsageMemo.delete(filePath);
  fileUsageMemo.set(filePath, entry);
  while (fileUsageMemo.size > MAX_MEMO_FILES) {
    const oldestKey = fileUsageMemo.keys().next().value;
    if (oldestKey === undefined) break;
    fileUsageMemo.delete(oldestKey);
  }
  return entry;
}

export function clearSessionUsageMemo() {
  fileUsageMemo.clear();
}

export function getSessionUsageMemoSize() {
  return fileUsageMemo.size;
}
