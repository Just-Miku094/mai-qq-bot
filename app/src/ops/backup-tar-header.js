// Parse the actual member names and sizes. Never infer them from tar's
// locale-dependent, quoted or line-wrapped terminal output.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function invalid(code = 'archive') {
  throw Object.assign(new Error(code), { code });
}

function cstring(bytes) {
  const end = bytes.indexOf(0);
  if (end < 0) return bytes;
  if (bytes.subarray(end).some(Boolean)) invalid();
  return bytes.subarray(0, end);
}

function number(bytes) {
  if (bytes[0] === 128) {
    // GNU binary size. Negative and unsafe integers are never meaningful here.
    let size = 0;
    for (const b of bytes.subarray(1)) {
      size = size * 256 + b;
      if (!Number.isSafeInteger(size)) invalid('limit');
    }
    return size;
  }
  const value = bytes.toString('latin1');
  if (!/^ *[0-7]+[\0 ]*$/.test(value)) invalid();
  return Number.parseInt(value, 8);
}

export function header(block) {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 32 : block[i];
  if (number(block.subarray(148, 156)) !== sum) invalid();
  const magic = block.toString('latin1', 257, 263);
  if (magic !== 'ustar\0' && magic !== 'ustar ' && magic !== '\0'.repeat(6)) invalid();
  const type = block[156] || 48;
  if (![48, 53, 76, 120].includes(type) || block.subarray(157, 257).some(Boolean)) invalid();
  const prefix = magic === 'ustar\0' ? cstring(block.subarray(345, 500)) : Buffer.alloc(0);
  const name = cstring(block.subarray(0, 100));
  return {
    name: prefix.length ? Buffer.concat([prefix, Buffer.from('/'), name]) : name,
    size: number(block.subarray(124, 136)), directory: type === 53,
    extended: type === 76 ? 'gnu' : type === 120 ? 'pax' : ''
  };
}

export function extension(kind, body) {
  if (!body.length) invalid();
  if (kind === 'gnu') {
    if (body.at(-1) !== 0) invalid();
    return { path: decoder.decode(cstring(body)) };
  }
  // PAX lengths are byte counts (UTF-8), including the decimal length and LF.
  const values = Object.create(null);
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(32, at);
    if (space <= at || space - at > 6) invalid();
    const count = body.toString('latin1', at, space);
    if (!/^[1-9]\d*$/.test(count)) invalid();
    const end = at + Number(count);
    if (end <= space + 2 || end > body.length || body[end - 1] !== 10) invalid();
    const record = decoder.decode(body.subarray(space + 1, end - 1));
    const split = record.indexOf('=');
    if (split <= 0) invalid();
    const key = record.slice(0, split);
    if (!/^(path|size|uid|gid|uname|gname|atime|mtime|ctime|birthtime|LIBARCHIVE\.creationtime|SCHILY\.(dev|ino|nlink))$/.test(key)
        || Object.hasOwn(values, key)) invalid();
    const value = record.slice(split + 1);
    if (key === 'size') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) invalid();
      values.size = Number(value);
    } else values[key] = value;
    at = end;
  }
  return values;
}

function safeParts(name, directory, maxDepth) {
  if (Buffer.byteLength(name) > 4096) invalid('limit');
  if (name.includes('\\') || name.startsWith('/') || !name) invalid();
  if (directory && name.endsWith('/')) name = name.slice(0, -1);
  while (name.startsWith('./')) name = name.slice(2);
  if (directory && name === '.') return [];
  const parts = name.split('/');
  if (parts.length > maxDepth) invalid('limit');
  for (const part of parts) {
    if (!part || /[. ]$/.test(part) || /[<>:"|?*\x00-\x1f\x7f]/.test(part) || Buffer.byteLength(part) > 255
      || /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i.test(part)) invalid();
  }
  return parts;
}

// Track implicit directories as well. "a/b" followed by a file "a", or
// two differently spelled names for the same directory, must not coalesce.
export function memberIndex(limits) {
  const root = { children: new Map() };
  let nodes = 0, names = 0, entries = 0, bytes = 0;
  return {
    add(item, extra) {
      const directory = item.directory;
      const length = extra?.size ?? item.size;
      if (directory && length) invalid();
      if (extra?.size !== undefined && item.size !== 0 && item.size !== length) invalid();
      if (++entries > limits.maxEntries || length > limits.maxFileBytes
          || length > limits.maxTotalBytes - bytes) invalid('limit');
      bytes += length;
      const name = extra?.path ?? decoder.decode(item.name);
      names += Buffer.byteLength(name);
      if (names > 32 * 1024 ** 2) invalid('limit');
      const parts = safeParts(name, directory, limits.maxDepth);
      let current = root, skip = false;
      for (const [i, part] of parts.entries()) {
        const key = part.normalize('NFC').toUpperCase();
        if (key === 'STACK-CREDENTIALS') {
          if (i !== 0 || (parts.length === 1 && !directory)) invalid();
          skip = true;
        }
        const isDir = directory || i < parts.length - 1;
        let node = current.children.get(key);
        if (!node) {
          if (++nodes > limits.maxEntries) invalid('limit');
          node = { name: part, children: isDir ? new Map() : null };
          current.children.set(key, node);
        } else if (!isDir || !node.children || node.name !== part) invalid();
        current = node;
      }
      if (current.declared) invalid();
      current.declared = true;
      return { parts, directory, length, skip };
    },
    summary: () => ({ entries, bytes })
  };
}
