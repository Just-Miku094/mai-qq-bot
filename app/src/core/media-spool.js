import fs from 'node:fs';
import { trackMedia } from './media-lifecycle.js';
import { createSpoolFile } from './media-spool-file.js';

export { mediaSpoolStats } from './media-spool-file.js';

const MiB = 1024 * 1024;
const HEADER = MiB + 16; // JPEG may have a frame header starting just before 1 MiB.
const MAX = 64 * MiB;
const inputs = new WeakMap();
const invalid = () => Object.assign(new Error('媒体输入无效或超过上限'), { mediaReason: 'input' });

export const isSpoolInput = value => inputs.has(value);

function lookup(value) {
  const record = inputs.get(value);
  if (!record) throw invalid();
  record.signal.throwIfAborted();
  return record;
}

export function mediaPrefix(value) {
  return Buffer.isBuffer(value) ? value : lookup(value).prefix;
}

// Only callers that must produce a complete in-memory result (e.g. inline
// image, SILK or sanitized text) should use this bounded materialization.
export async function readSpoolBuffer(value, signal, cap = 12 * MiB) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > MAX || value?.length > cap) throw invalid();
  if (Buffer.isBuffer(value)) return value;
  const record = lookup(value);
  const file = record.disk.checkedPath();
  if (value.length === record.prefix.length) return record.prefix;
  const reader = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await reader.stat();
    const current = fs.lstatSync(record.disk.checkedPath());
    if (stat.dev !== current.dev || stat.ino !== current.ino || stat.size !== value.length) throw invalid();
    const out = Buffer.allocUnsafe(value.length);
    record.prefix.copy(out);
    for (let offset = record.prefix.length; offset < value.length;) {
      record.signal.throwIfAborted();
      signal?.throwIfAborted();
      const n = Math.min(64 * 1024, out.length - offset);
      const { bytesRead } = await reader.read(out, offset, n, offset);
      if (!bytesRead) throw invalid();
      offset += bytesRead;
    }
    record.signal.throwIfAborted();
    signal?.throwIfAborted();
    return out;
  } finally { await reader.close(); }
}

// File names are never accepted as input. The opaque object expires when the
// download consumer returns. Legacy in-memory inputs use the same space gate.
export async function useSpoolInput(value, signal, action) {
  signal.throwIfAborted();
  if (!Buffer.isBuffer(value)) {
    const record = lookup(value);
    const out = await action(record.disk.checkedPath());
    signal.throwIfAborted();
    return out;
  }
  if (!value.length || value.length > MAX) throw invalid();
  const disk = createSpoolFile(value.length, false, signal);
  try {
    await disk.append(value);
    await disk.finish();
    return await action(disk.checkedPath());
  } finally {
    await disk.dispose();
    signal.throwIfAborted();
  }
}

function openSink(kind, signal, { length = null, contentType = '' }) {
  if (length !== null && (!Number.isSafeInteger(length) || length < 0 || length > MAX)) throw invalid();
  const direct = kind !== 'image' || length > MiB || /^image\/gif\b/i.test(contentType);
  let total = 0, prefix, disk, value, pending, disposed, finished = false;

  async function append(chunk) {
    if (!Buffer.isBuffer(chunk) || total + chunk.length > (length ?? MAX)) throw invalid();
    if (!chunk.length) return;
    // Retain only a fixed prefix. Small known inputs allocate exactly their
    // length. Unknown bodies grow geometrically, never collecting chunk arrays.
    const end = total + chunk.length;
    const need = Math.min(HEADER, end);
    if (!prefix || prefix.length < need) {
      const size = Math.min(HEADER, length ?? Math.max(need, prefix ? prefix.length * 2 : 4096));
      const grown = Buffer.allocUnsafeSlow(size);
      prefix?.copy(grown, 0, 0, total);
      prefix = grown;
    }
    if (total < need) chunk.copy(prefix, total, 0, need - total);
    if (!disk && (direct || end > MiB || (end >= 3 && prefix.toString('latin1', 0, 3) === 'GIF'))) {
      disk = createSpoolFile(length, true, signal);
      if (total) await disk.append(prefix.subarray(0, total));
    }
    if (disk) await disk.append(chunk);
    total = end;
  }

  async function complete() {
    if (!total || (length !== null && total !== length)) throw invalid();
    if (disk) await disk.finish();
    finished = true;
    const head = prefix.subarray(0, total);
    if (!disk) return head;
    value = Object.freeze({ length: total });
    inputs.set(value, { disk, signal, prefix: head });
    return value;
  }

  async function run(fn) {
    signal.throwIfAborted();
    if (pending || finished || disposed) throw invalid();
    try {
      pending = fn();
      return await pending;
    } finally { pending = null; }
  }

  function abort() {
    return disposed ??= (async () => {
      try { await pending; } catch { /* the writer reports its own failure */ }
      if (value) inputs.delete(value);
      if (disk) await disk.dispose();
    })();
  }
  return { write: chunk => run(() => append(chunk)), finish: () => run(complete), abort };
}

export function withMediaSpool({ signal, kind }, action) {
  return trackMedia(signal, async linked => {
    let sink, closed = false;
    try {
      const result = await action(options => {
        linked.throwIfAborted();
        if (closed || sink) throw invalid();
        sink = openSink(kind, linked, options);
        return sink;
      });
      linked.throwIfAborted();
      return result;
    } finally {
      closed = true;
      await sink?.abort();
    }
  });
}
