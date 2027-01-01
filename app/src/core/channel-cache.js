// 缓存是独立文件。删改渠道时先持久作废旧价，再提交配置。中间断电至多
// 让原配置缺一份可重新拉取的表，不能让同名重建的渠道复用已撤销的价。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from './paths.js';
import { isPlainObject } from './config-merge.js';

const file = path.join(DATA_DIR, 'channel-prices.json');

export function readChannelCache() {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, feeds: {}, autoProbeAt: {}, removedAt: {} };
    throw error;
  }
  if (data?.version !== 1 || !isPlainObject(data.feeds)
    || ['autoProbeAt', 'removedAt'].some(k => Object.hasOwn(data, k) && !isPlainObject(data[k]))) {
    throw new Error('Invalid channel price cache');
  }
  return data;
}

export function writeChannelCache(data) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(tmp, file);
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      try { fs.unlinkSync(tmp); } catch { /* 已不存在 */ }
    }
    throw error;
  }
}

// 不写入其余渠道的运行态快照，也不覆盖首次读失败的文件。已作废则无第二次写。
export function retireChannelCache(vendors) {
  if (!vendors.length) return false;
  const data = readChannelCache();
  const removed = Object.assign(Object.create(null), data.removedAt);
  let changed = false;
  for (const vendor of vendors) {
    if (!Object.hasOwn(data.feeds, vendor) && Object.hasOwn(removed, vendor)) continue;
    delete data.feeds[vendor];
    removed[vendor] = Date.now();
    changed = true;
  }
  if (changed) writeChannelCache({ ...data, removedAt: removed });
  return changed;
}

function targets(cfg) {
  const rows = cfg?.api?.channelPriceFeeds;
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const name = String(row?.vendor || '').trim(), url = String(row?.url || '').trim();
    if (name && url && !map.has(name)) map.set(name, url);
  }
  return map;
}

export function retireChangedChannels(before, next) {
  if (before === next || !before?.api?.channelPriceFeeds?.length) return false;
  const wanted = targets(next);
  const obsolete = [];
  for (const [vendor, url] of targets(before)) {
    if (wanted.get(vendor) !== url) obsolete.push(vendor);
  }
  return retireChannelCache(obsolete);
}
