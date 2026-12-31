// SQLite may silently treat a truncated or corrupt WAL as an older snapshot.
// Check complete pages, the header and every committed frame before asking
// SQLite to replay the isolated copy. Never trust an archived shared index.
import fs from 'node:fs';

function ensure(value) {
  if (!value) throw Object.assign(new Error('database'), { code: 'database' });
}

function prefix(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const data = Buffer.alloc(bytes);
    ensure(fs.readSync(fd, data, 0, bytes, 0) === bytes);
    return data;
  } finally { fs.closeSync(fd); }
}

function readWal(file, size, page, check) {
  ensure(size > 32 && (size - 32) % (page + 24) === 0);
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(32);
    ensure(fs.readSync(fd, head) === head.length);
    const magic = head.readUInt32BE(0);
    ensure((magic === 0x377f0682 || magic === 0x377f0683)
      && head.readUInt32BE(4) === 3007000 && head.readUInt32BE(8) === page);
    const read = magic & 1 ? 'readUInt32BE' : 'readUInt32LE';
    let a = 0, b = 0;
    function checksum(data, offset, end) {
      for (let i = offset; i < end; i += 8) {
        a = (a + data[read](i) + b) >>> 0;
        b = (b + data[read](i + 4) + a) >>> 0;
      }
    }
    checksum(head, 0, 24);
    ensure(head.readUInt32BE(24) === a && head.readUInt32BE(28) === b);
    const frame = Buffer.alloc(24 + page);
    let pages = 0;
    for (let i = 32; i < size; i += frame.length) {
      check();
      ensure(fs.readSync(fd, frame) === frame.length && frame.readUInt32BE(0) > 0
        && frame.subarray(8, 16).equals(head.subarray(16, 24)));
      checksum(frame, 0, 8);
      checksum(frame, 24, frame.length);
      ensure(frame.readUInt32BE(16) === a && frame.readUInt32BE(20) === b);
      pages = frame.readUInt32BE(4);
    }
    ensure(pages > 0);
    return { pages, frames: (size - 32) / frame.length, salt: head.subarray(16, 24), a, b };
  } finally { fs.closeSync(fd); }
}

export function verifySnapshot(file, sizes, check) {
  const header = prefix(file, 100);
  ensure(header.toString('latin1', 0, 16) === 'SQLite format 3\0');
  const p = header.readUInt16BE(16);
  const page = p === 1 ? 65536 : p;
  ensure(page >= 512 && !(page & (page - 1)) && sizes.main % page === 0);
  const pages = sizes.main / page;
  ensure(header.readUInt32BE(28) === pages);
  const hasWal = header[18] === 2 && header[19] === 2;
  ensure(hasWal || (header[18] === 1 && header[19] === 1));
  if (sizes.wal !== undefined || sizes.shm !== undefined) ensure(hasWal && sizes.wal !== undefined);
  const wal = sizes.wal ? readWal(file + '-wal', sizes.wal, page, check) : null;
  if (sizes.shm !== undefined) {
    ensure(sizes.shm >= 32768 && sizes.shm % 32768 === 0);
    const index = prefix(file + '-shm', 96);
    ensure(index.subarray(0, 48).equals(index.subarray(48)));
    const read = index.readUInt32LE(0) === 3007000 ? 'readUInt32LE' : 'readUInt32BE';
    ensure(index[read](0) === 3007000 && index[12] === 1 && index[read](16) === (wal?.frames ?? 0));
    if (wal) ensure(index[read](20) === wal.pages && index[read](24) === wal.a
      && index[read](28) === wal.b && index.subarray(32, 40).equals(wal.salt));
  }
  return { pages: wal?.pages ?? pages, page };
}
