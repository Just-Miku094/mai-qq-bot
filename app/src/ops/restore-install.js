import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { acquireMaintenanceLock } from '../core/maintenance.js';
import { inspectInstanceLock } from '../core/instance-lock.js';
import { formatStamp, serviceLoaded, sleep, systemctlUser } from './shared.js';
import { identify, reject, reserve, statOf, tempTree, treeSeal } from './restore-files.js';

const runtime = new Set(['.server.lock', '.auto-update.lock', '.auto-update.lock.takeover',
  '.deploy.lock', '.deploy.lock.takeover', '.deploy-in-progress', '.maintenance.lock']);

const inode = st => st && [st.dev, st.ino].join(':');
const occupied = dir => ['live', 'foreign', 'transient'].includes(inspectInstanceLock(dir).state);

export function restoreTarget(input) {
  const requested = path.resolve(input);
  const initial = statOf(requested);
  const target = initial ? fs.realpathSync(requested) : requested;
  if (target === path.parse(target).root) reject('target');
  const old = statOf(target);
  if (old && !old.isDirectory()) reject('target');
  const parent = path.dirname(target);
  let ancestor = parent;
  while (!statOf(ancestor)) ancestor = path.dirname(ancestor);
  const realAncestor = fs.realpathSync(ancestor);
  const parentId = inode(statOf(realAncestor));
  function verify() {
    const named = statOf(requested);
    if (inode(named) !== inode(initial) || inode(statOf(target)) !== inode(old)
      || (initial?.isSymbolicLink() && identify(named) !== identify(initial))
      || (initial && fs.realpathSync(requested) !== target)
      || fs.realpathSync(ancestor) !== realAncestor || inode(statOf(realAncestor)) !== parentId) reject('target');
    if (statOf(parent) && fs.realpathSync(parent) !== path.resolve(realAncestor, path.relative(ancestor, parent))) reject('target');
  }
  verify();
  return { target, old, parent, verify };
}

async function prepareFiles(src, dst, opts) {
  const copied = new Map();
  const hash = async file => {
    const digest = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) {
      opts.check();
      digest.update(chunk);
    }
    return digest.digest('hex');
  };
  async function copy(dir, dest) {
    fs.mkdirSync(dest, { mode: 0o700 });
    copied.set(dest, inode(statOf(dest)));
    for (const name of fs.readdirSync(dir)) {
      opts.check();
      if (dir === src && runtime.has(name)) continue;
      const from = path.join(dir, name);
      const to = path.join(dest, name);
      const st = statOf(from);
      if (st.isDirectory()) await copy(from, to);
      else {
        if (!st.isFile() || st.nlink !== 1n) reject('changed');
        reserve(dest, st.size);
        const digest = crypto.createHash('sha256');
        // Opening the output may throw synchronously before pipeline owns
        // either stream. Don't start reading or leave an unhandled open.
        const output = fs.createWriteStream(to, { flags: 'wx', mode: 0o600, flush: true });
        try {
          await pipeline(async function* read() {
            const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
            for await (const chunk of fs.createReadStream(from, { flags, signal: opts.signal })) {
              opts.check();
              digest.update(chunk);
              yield chunk;
            }
          }, output, { signal: opts.signal });
        } finally { output.destroy(); }
        const saved = statOf(to);
        if (!saved?.isFile() || saved.size !== st.size || digest.digest('hex') !== await hash(to)) reject('changed');
        copied.set(to, identify(saved));
      }
    }
  }
  await copy(src, dst);
  // An earlier member can be replaced while a later one is being copied.
  // Compare the finished tree to the per-write identities, not to itself.
  function verify(file) {
    const st = statOf(file);
    if (!st || !copied.has(file) || copied.get(file) !== (st.isDirectory() ? inode(st) : identify(st))) reject('changed');
    copied.delete(file);
    if (st.isDirectory()) for (const child of fs.readdirSync(file)) verify(path.join(file, child));
  }
  verify(dst);
  if (copied.size) reject('changed');
}

function recheckLock(lock, stamp) {
  const file = statOf(lock.file);
  if (!file?.isFile() || identify(file) !== stamp) reject('busy');
  const now = JSON.parse(fs.readFileSync(lock.file, 'utf8'));
  if (now.pid !== lock.owner.pid || now.startedAt !== lock.owner.startedAt || now.hostname !== lock.owner.hostname) reject('busy');
}

const managed = {
  loaded: serviceLoaded,
  wait: sleep,
  command: (verb, unit) => systemctlUser([verb, unit], { timeout: 60000 })
};

async function install(plan, cfg, service) {
  const { target, previous, pre, failed, prepared, verify } = plan;
  const loaded = service.loaded(cfg.service);
  const command = verb => service.command(verb, cfg.service);
  const start = async () => {
    const result = command('start');
    await service.wait(3000);
    return result.ok && String(command('is-active').stdout).trim() === 'active';
  };
  // Final check after the service probe, before the very first stop.
  verify();
  if (loaded && !command('stop').ok) {
    command('start');
    reject('restore');
  }
  let moved = false, committed = false;
  try {
    if (loaded) await service.wait(2000);
    verify();
    if (occupied(target)) reject('occupied');
    if (previous) {
      fs.renameSync(target, pre);
      moved = true;
    }
    if (statOf(target)) reject('target');
    fs.renameSync(prepared, target);
    committed = true;
  } finally {
    if (!committed && moved) {
      if (statOf(target) || inode(statOf(pre)) !== previous) reject('manual');
      try { fs.renameSync(pre, target); } catch { reject('manual'); }
    }
    if (!committed && loaded) {
      if (!previous || inode(statOf(target)) !== previous || !await start()) reject('manual');
    }
  }
  if (loaded && !await start()) {
    if (!command('stop').ok || !previous || inode(statOf(pre)) !== previous
      || inode(statOf(target)) !== plan.readyId || statOf(failed) || occupied(target)) reject('manual');
    try {
      fs.renameSync(target, failed);
      fs.renameSync(pre, target);
    } catch { reject('manual'); }
    if (!await start()) reject('manual');
    reject('rolledBack');
  }
}

export async function installCheckedBackup(view, cfg, destination, service = managed) {
  const { dataRoot, bytes, check, validate, signal } = view;
  const { parent, target, old } = destination;
  destination.verify();
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  destination.verify();
  const parentId = inode(statOf(fs.realpathSync(parent)));
  if (old && old.dev !== statOf(fs.realpathSync(parent)).dev) reject('target');
  reserve(parent, bytes);
  const work = tempTree(parent, '.restore-stage-');
  let lock;
  try {
    const prepared = path.join(work.dir, 'ready');
    await prepareFiles(dataRoot, prepared, { check, signal });
    const ready = treeSeal(prepared, check);
    const stamp = formatStamp() + '-' + crypto.randomBytes(5).toString('hex');
    const plan = {
      target, prepared, previous: inode(old), readyId: inode(statOf(prepared)),
      pre: target + '.pre-restore-' + stamp, failed: target + '.restore-failed-' + stamp
    };
    validate();
    destination.verify();
    lock = acquireMaintenanceLock(target, { kind: 'restore' });
    const lockId = identify(statOf(lock.file));
    plan.verify = () => {
      destination.verify();
      if (inode(statOf(fs.realpathSync(parent))) !== parentId || statOf(plan.pre) || statOf(plan.failed)) reject('target');
      work.verify();
      if (treeSeal(prepared, check).seal !== ready.seal) reject('changed');
      reserve(parent, 0);
      recheckLock(lock, lockId);
      validate();
    };
    plan.verify();
    await install(plan, cfg, service);
  } finally {
    try { lock?.release(); } finally { work.dispose(); }
  }
}
