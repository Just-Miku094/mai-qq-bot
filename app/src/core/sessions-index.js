import fs from 'node:fs';
import path from 'node:path';
import { SESSIONS_DIR, sessionFile, trySessionFiles, groupBySession, readAnySession } from './sessions-archive.js';
import { tryArchiveLock } from './sessions-archive-lock.js';
import { isSettlementPending } from './sessions-settlement.js';
import { archiveStat, assertArchiveDirectory, assertUnchanged, MAX_ARCHIVE_BYTES, readArchive } from './sessions-archive-io.js';
import { check, replace, retire, snapshot } from './sessions-durable.js';
import { summary, compareSummaryDesc } from './sessions-summary.js';

// 摘要索引（追加式 JSONL）。隐藏名 + 不是 .json 后缀，不会被留档扫描当成会话文件。
const INDEX_FILE = path.join(SESSIONS_DIR, '.sessions-index.jsonl');
const INDEX_FORMAT = 1;

/**
 * 建立内存索引（启动唯一入口）。
 *
 * 历史做法是 readdir + 逐个 JSON.parse 全部留档：1312 个文件 / 111MB 文本要 3.1 秒，
 * 且完全同步，直接顶在启动路径上（2026-10-30 实测）。现在优先读追加式摘要日志：
 *   - 命中索引 → 只解析"索引里没有的文件"与"元信息变了/上次没跑完"的少数几张；
 *   - 没有索引/索引损坏 → 一次性全量扫描（老用户首次升级），扫完马上写索引；
 *   - 索引里有、磁盘上已没有的条目直接丢弃（外部删除/手工清理自愈）；
 *   - 外部新放进来的文件（恢复备份）会被单独解析并补进索引，不会从列表里消失。
 *
 * 索引行里除摘要外还记 `f:{size,mtimeMs}`：启动时只 stat 不 parse，元信息对得上就信任摘要。
 * 这样"终态写失败但索引已追加成功"（列表说 done、文件还是 running）也能在下次启动被发现并修正 ——
 * 否则那条记录会永远卡在 running：既不压缩、也不按保留期/预算回收。
 */
export function loadIndex(registry) {
  const files = trySessionFiles();
  if (!files) {
    // 列举失败（EACCES/EBUSY/EMFILE…）不能当成"目录真的空了"——那会把索引压实成空文件。
    console.error('[sessions] 读取留档目录失败，本次启动保留空索引、不重写磁盘索引');
    return;
  }
  // 同一 id 的 .json 与 .json.gz 并存时优先未压缩那份（压缩收尾崩溃的残留）；
  // 但明文坏掉时要能回退读 .gz，所以两种形态都留着。
  const byId = groupBySession(files);
  const pick = (entry) => entry.primary || entry.gz;

  const cached = readIndexLog();
  registry._indexLines = cached?.lines || 0;
  const records = cached?.map ?? new Map();   // id -> { s: 摘要, f: {size,mtimeMs}|null }
  let dirty = cached === null;

  for (const id of [...records.keys()]) {
    if (!byId.has(id)) { records.delete(id); dirty = true; }
  }

  // 元信息校验：文件在上次写索引后又变过（运行中被杀、终态写失败、外部改写）→ 重读这一份。
  // 正常情况下这里只有 0–2 个文件不一致。
  for (const [id, rec] of records) {
    const entry = byId.get(id);
    if (!entry) continue;
    const meta = rec.f;
    if (meta && Number.isFinite(Number(meta.size))) {
      let stat;
      try {
        stat = fs.lstatSync(pick(entry).file);
        if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
          records.delete(id);
          dirty = true;
          continue;
        }
      } catch { continue; }
      if (stat.size === Number(meta.size) && Math.abs(stat.mtimeMs - Number(meta.mtimeMs)) < 2) continue;
    }
    // 没有元信息 = 上次写盘失败后的索引行（或 stat 失败）：必须读文件确认，不能信任摘要。
    const data = readAnySession(entry);
    if (!data?.id) continue;
    rec.s = summary(data);
    rec.f = fileMeta(id);
    dirty = true;
  }

  // 索引里没有的文件：首次升级（cached === null）时是全部，之后只有外部放入的。
  for (const [id, entry] of byId) {
    if (records.has(id)) continue;
    const data = readAnySession(entry);
    if (!data?.id) continue;
    records.set(id, { s: summary(data), f: fileMeta(id) });
    dirty = true;
  }

  // 硬崩溃残留的 running/waiting：必须读原文件才能确认（索引里的状态只是上次写的摘要），
  // 而进程刚起来不可能有真的在跑的会话；不回收的话控制台会一直显示"运行中"。
  for (const [id, rec] of records) {
    if (rec.s.status !== 'running' && rec.s.status !== 'waiting') continue;
    const entry = byId.get(id);
    if (!entry) continue;
    const data = readAnySession(entry);
    if (!data?.id) continue;
    if (data.status === 'running' || data.status === 'waiting') {
      const original = JSON.stringify(data);
      data.status = 'aborted';
      data.waitUntil = null;
      // endedAt 也要补：控制台的详情头用它区分"· 结束"与"· 进行中"，
      // 只改 status 会出现"中止徽标 + 进行中"同屏矛盾（2026-09-29 审查 P2）。
      data.endedAt = data.endedAt ?? Date.now();
      data.abortedAt = Date.now();
      const repaired = repairArchive(id, data, original);
      if (!repaired) {
        // 写回失败：内存里虽然改成了 aborted，但磁盘上仍是 running。
        // 不能把"已修正"写进索引（否则下次启动 stat 匹配、永远不再重试），
        // 保持原摘要并置 f=null 强制下次重读重试。
        rec.f = null;
        dirty = true;
        continue;
      }
    }
    rec.s = summary(data);      // 用真实 usage/结束时间刷新摘要
    rec.f = fileMeta(id);       // 写回后元信息也变了
    dirty = true;
  }

  registry._indexRecords = records;
  registry.index = [...records.values()].map((rec) => rec.s).sort(compareSummaryDesc);
  // 索引行数明显多于有效条目（历次追加/删除的沉淀）就在启动时压实一次
  if (dirty || (cached && cached.lines > registry.index.length * 2 + 500)) compactIndex(registry);
}

/** 读追加式索引日志；不存在/全是坏行返回 null（触发全量重建）。 */
function readIndexLog() {
  let text = '';
  try { text = snapshot(INDEX_FILE, MAX_ARCHIVE_BYTES)?.raw.toString('utf8') || ''; } catch { return null; }
  const map = new Map();   // id -> { s, f }
  let lines = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    lines += 1;
    try {
      const obj = JSON.parse(line);
      const s = obj?.s;
      if (!s?.id) continue;
      const f = obj?.f && Number.isFinite(Number(obj.f.size))
        ? { size: Number(obj.f.size), mtimeMs: Number(obj.f.mtimeMs) || 0 }
        : null;
      map.set(String(s.id), { s, f });
    } catch { /* 半行（崩溃时写了半条）：跳过，下次压实会重写 */ }
  }
  return map.size ? { map, lines } : null;
}

/** 整份重写索引（原子替换）。只在启动/压实/大规模变更时调用，不在热路径。 */
function compactIndex(registry) {
  try {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${INDEX_FILE}.${process.pid}.tmp`;
    assertArchiveDirectory();
    const body = registry.index.map((entry) => {
      // 记录里的 f=null 是"写盘失败、必须重读"的标记，不能被重新 stat 出来的
      // "旧文件元信息"覆盖（那会让下次启动误以为摘要仍然有效）。
      const rec = registry._indexRecords?.get(entry.id);
      const f = rec ? rec.f : fileMeta(entry.id);
      return JSON.stringify({ v: INDEX_FORMAT, s: entry, ...(f ? { f } : {}) });
    }).join('\n');
    const previous = fs.lstatSync(INDEX_FILE, { throwIfNoEntry: false }) ? { stat: archiveStat(INDEX_FILE) } : null;
    replace(INDEX_FILE, Buffer.from(body ? `${body}\n` : ''), previous, tmp);
    registry._indexLines = registry.index.length;
  } catch (error) {
    // 索引写不了不影响正确性：下次启动退化为全量扫描
    console.error('[sessions] 索引压实失败:', error?.message ?? error);
  }
}

/** 留档文件的 {size,mtimeMs}，用于启动时判断摘要是否过期。 */
export function fileMeta(id) {
  for (const file of [sessionFile(id), `${sessionFile(id)}.gz`]) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) continue;
      return { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
    } catch { /* 试下一形态 */ }
  }
  return null;
}

/** 文件形态变了（压缩）后刷新索引里的元信息，避免下次启动把它当"过期摘要"再解压一遍。 */
export function refreshIndexMeta(registry, id) {
  const rec = registry._indexRecords?.get(String(id));
  if (!rec) return;
  rec.f = fileMeta(id);
  appendIndex(registry, rec.s, rec.f);
}

/**
 * 追加一条摘要（create/finish 各一条，约 2 行/次运行）。
 * `meta` 省略（undefined）= 现场 stat；显式传 null = **写盘失败，必须重读**，不能拿旧文件
 * 的 size/mtime 冒充"摘要与文件一致"（否则下次启动会信任错误的 done 摘要）。
 */
export function appendIndex(registry, summary, meta) {
  try {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true, mode: 0o700 });
    const f = meta === undefined ? fileMeta(summary.id) : meta;
    const line = JSON.stringify({ v: INDEX_FORMAT, s: summary, ...(f ? { f } : {}) });
    assertArchiveDirectory();
    if (fs.lstatSync(INDEX_FILE, { throwIfNoEntry: false })) archiveStat(INDEX_FILE);
    const flag = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
      (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    fs.appendFileSync(INDEX_FILE, `${line}\n`, { mode: 0o600, flag });
    registry._indexLines = (registry._indexLines || 0) + 1;
    const id = String(summary.id);
    const rec = registry._indexRecords?.get(id);
    if (rec) { rec.s = summary; rec.f = f; }
    else registry._indexRecords?.set(id, { s: summary, f });   // 新会话也要进记录表，否则压实会重新 stat
    // 常驻进程也要压实：不压实就是又一个无界增长文件。阈值和启动时同一口径。
    if (registry._indexLines > Math.max(1000, registry.index.length * 2)) compactIndex(registry);
  } catch { /* 索引是缓存，写失败只影响下次启动速度 */ }
}

/**
 * 只改写会话文件本身（原子替换 + 0600，紧凑 JSON）。
 * 不走 persist：它会在"非运行态"时累加今日用量，而启动回收不是一次真实运行，
 * 每重启一次就把这轮用量重复记一次。
 */
function repairArchive(id, data, original) {
  const release = tryArchiveLock(id);
  if (!release) return false;
  try {
    assertArchiveDirectory();
    if (isSettlementPending(id)) return false;
    const file = sessionFile(id);
    const plain = snapshot(file, MAX_ARCHIVE_BYTES);
    const gz = file + '.gz';
    const compressed = fs.lstatSync(gz, { throwIfNoEntry: false })
      ? readArchive(gz, true, plain?.raw.length) : null;
    if (plain && compressed) check(plain.raw.equals(compressed.raw));
    check(JSON.stringify(JSON.parse((plain || compressed).raw.toString('utf8'))) === original);
    if (compressed) assertUnchanged(gz, compressed.stat);
    const final = Buffer.from(JSON.stringify(data));
    check(final.length <= MAX_ARCHIVE_BYTES);
    replace(file, final, plain, file + '.' + process.pid + '.tmp');
    if (compressed) retire(gz, compressed);
    return true;
  } catch {
    console.error('[sessions] 会话恢复失败，保留原件或已验证的修复副本');
    return false;
  } finally { release(); }
}
