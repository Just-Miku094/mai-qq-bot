import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
export function readObject(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid object: ${path.basename(file)}`);
  }
  return parsed;
}

export function writeObject(file, value, baseline) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (!fs.lstatSync(file).isFile() || JSON.stringify(readObject(file)) !== baseline) {
      throw new Error('Configuration changed');
    }
    fs.renameSync(temp, file);
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { fs.rmSync(temp, { force: true }); }
}

export function rawRevision(dataDir) {
  try {
    return fs.readFileSync(path.join(dataDir, 'deployed-revision'), 'utf8')
      .trim();
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}
