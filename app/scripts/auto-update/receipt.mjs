import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readAutoUpdateState, writeAutoUpdateState } from '../../src/auto-update.js';
import { readJsonBounded } from '../../src/core/http-body.js';
import { readObject } from './files.mjs';
import { checkInstallation } from './policy.mjs';

const name = '.auto-update-handoff.json';
const file = ctx => path.join(ctx.dataDir, name);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const identifier = ctx => sha(JSON.stringify([ctx.appDir, ctx.dataDir, ctx.service]));

function exists(p) {
  return !!fs.lstatSync(p, { throwIfNoEntry: false });
}
function sync(p) {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function save(ctx, record) {
  const temp = file(ctx) + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(record) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file(ctx));
    sync(ctx.dataDir);
  } finally { fs.rmSync(temp, { force: true }); }
}
function finalize(ctx, record) {
  sync(ctx.paths.state);
  sync(ctx.dataDir);
  fs.unlinkSync(file(ctx));
  sync(ctx.dataDir);
  ctx.retain = false;
  if (record.runId !== ctx.runId) ctx.locks.cleanupRecovered(record.runId);
}
function regular(root, relative) {
  const p = path.join(root, relative);
  const st = fs.lstatSync(p);
  if (!st.isFile() || st.nlink !== 1 || st.size > 32 * 1024 * 1024 || fs.realpathSync(p) !== p) {
    throw new Error('Invalid deployment evidence');
  }
  return fs.readFileSync(p);
}
// Include the runtime trees, not only the five required entry points.
// Match deploy.sh's exclusions. Never descend into data, dependencies or symlinks.
export function identity(root) {
  const rows = [];
  let total = 0;
  function scan(relative, depth) {
    const p = path.join(root, relative);
    const st = fs.lstatSync(p);
    if (depth > 32 || rows.length >= 50000 || fs.realpathSync(p) !== p) throw new Error('Invalid tree');
    if (st.isDirectory()) {
      for (const item of fs.readdirSync(p).sort()) {
        const child = relative + '/' + item;
        if (/^scripts\/docker-[^/]*\.(?:sh|mjs)$/.test(child) || item.endsWith('.log')) continue;
        scan(child, depth + 1);
      }
    } else {
      total += st.size;
      if (total > 256 * 1024 * 1024) throw new Error('Evidence limit exceeded');
      rows.push([relative, sha(regular(root, relative))]);
    }
  }
  try {
    for (const p of ['package.json', 'package-lock.json', 'deploy.sh', 'src/server.js', 'scripts/auto-update.mjs']) {
      if (!fs.lstatSync(path.join(root, p)).isFile()) return '';
    }
    for (const p of ['package.json', 'package-lock.json', 'deploy.sh', 'src', 'scripts', 'ui']) {
      if (p !== 'ui' || exists(path.join(root, p))) scan(p, 1);
    }
    return sha(JSON.stringify(rows));
  } catch { return ''; }
}
function clear(ctx) {
  return !['.deploy.lock', '.deploy-in-progress'].some(n => exists(path.join(ctx.dataDir, n)));
}
export async function healthy(ctx) {
  try {
    const cfg = readObject(ctx.configFile);
    const port = Number(cfg.server?.port) || 3210;
    const host = ['::', '[::]', '::1', '[::1]'].includes(cfg.server?.host) ? '[::1]' : '127.0.0.1';
    const res = await fetch('http://' + host + ':' + port + '/healthz', {
      redirect: 'error', signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(2000)])
    });
    const h = await readJsonBounded(res, 16 * 1024);
    const pkg = JSON.parse(regular(ctx.appDir, 'package.json'));
    return res.ok && h.ok === true && typeof pkg.name === 'string' && pkg.name === h.name &&
      typeof pkg.version === 'string' && pkg.version.length > 0 && pkg.version === h.version;
  } catch { return false; }
}

export function begin(ctx, transport, wasHealthy) {
  const { dataDir, runId, repository, branch, targetRevision, targetVersion, mode } = ctx;
  if (exists(file(ctx)) || exists(path.join(dataDir, '.deploy-in-progress'))) throw new Error('Unresolved deployment');
  if (exists(path.join(dataDir, '.deploy.lock'))) {
    throw Object.assign(new Error('Another deployment is running'), { code: 'UPDATE_BUSY', busy: true });
  }
  const source = fs.realpathSync(ctx.workDir);
  const live = fs.realpathSync(ctx.appDir);
  if (source === live || live.startsWith(source + path.sep) || source.startsWith(live + path.sep)) {
    throw new Error('Source and installation directories overlap');
  }
  const data = fs.realpathSync(ctx.dataDir);
  for (const name of ['src', 'scripts', 'ui']) {
    const tree = path.join(live, name);
    if (data === tree || data.startsWith(tree + path.sep)) throw new Error('Data overlaps runtime files');
  }
  const dir = identity(ctx.workDir);
  if (!dir || dir !== ctx.candidateIdentity) throw new Error('Candidate changed during checks');
  const record = {
    version: 1, runId, installation: identifier(ctx), source: sha(JSON.stringify([repository, branch])),
    mode, transport, targetRevision, targetVersion, previous: ctx.previousRevision,
    before: identity(ctx.appDir), after: dir, wasHealthy, snapshot: '', stage: 'dispatch'
  };
  ctx.retain = true;
  save(ctx, record);
  return record;
}
export function watchSnapshot(ctx, record) {
  let tail = '';
  return chunk => {
    if (record.snapshot) return;
    tail = (tail + chunk.toString()).slice(-8192);
    const m = /Created rollback snapshot: ([^\r\n]+)\r?\n/.exec(tail);
    if (m && path.dirname(m[1]) === path.join(ctx.dataDir, 'deploy-backups')
        && /^\d{8}T\d{6}Z-\d+$/.test(path.basename(m[1]))) {
      record.snapshot = path.basename(m[1]);
      save(ctx, record);
    }
  };
}
export function settled(ctx, record, stage) {
  record.stage = stage;
  save(ctx, record);
}
export function ownsStatus(ctx, runId) {
  const current = readAutoUpdateState(ctx.dataDir);
  return current.runId === runId && current.status !== 'queued' && !exists(ctx.paths.request);
}
export function patchOwn(ctx, runId, patch) {
  if (!ownsStatus(ctx, runId)) return false;
  writeAutoUpdateState(ctx.dataDir, patch);
  return true;
}
function settleBusy(ctx, r) {
  patchOwn(ctx, r.runId, { status: 'idle', phase: 'complete', completedAt: Date.now(), reason: 'deployment-busy', error: '' });
  finalize(ctx, r);
}

async function classify(ctx, r) {
  if (!clear(ctx)) return '';
  if (!await healthy(ctx) || !clear(ctx)) return '';
  const meta = readObject(ctx.deploymentFile);
  checkInstallation(meta, ctx);
  const revision = regular(ctx.dataDir, 'deployed-revision').toString().trim();
  const current = identity(ctx.appDir);
  if (r.stage === 'returned' && current && current === r.after && revision === r.targetRevision &&
      sha(JSON.stringify([meta.repository, meta.branch])) === r.source) return 'succeeded';
  if (r.stage === 'failed' && r.wasHealthy && r.before && r.before === current && revision === r.previous &&
      /^\d{8}T\d{6}Z-\d+$/.test(r.snapshot) &&
      identity(path.join(ctx.dataDir, 'deploy-backups', r.snapshot, 'app')) === r.before) return 'recovered';
  return '';
}
export async function reconcile(ctx) {
  const marker = path.join(ctx.dataDir, '.deploy-in-progress');
  let record;
  try {
    if (!exists(file(ctx)) && !exists(marker)) {
      const previous = readAutoUpdateState(ctx.dataDir);
      if (ctx.locks.abandonedRunId && ctx.locks.abandonedRunId === previous.runId
          && ['checking', 'testing'].includes(previous.status)) {
        patchOwn(ctx, previous.runId, {
          status: 'idle', phase: 'complete', completedAt: Date.now(), reason: 'interrupted-before-deploy'
        });
      }
      return false;
    }
    ctx.retain = true;
    record = JSON.parse(regular(ctx.dataDir, name));
    if (record.version !== 1 || record.installation !== identifier(ctx)
        || !/^[0-9a-f]{32}$/.test(record.runId) || !/^[0-9a-f]{40}$/.test(record.targetRevision)) {
      throw new Error('Invalid receipt');
    }
    if (record.stage === 'busy' && !exists(marker)) {
      settleBusy(ctx, record);
      return true;
    }
    const result = await classify(ctx, record);
    if (result) {
      const ok = result === 'succeeded';
      const now = Date.now();
      const current = readAutoUpdateState(ctx.dataDir);
      if (!(current.runId === record.runId && current.status === result)) {
        patchOwn(ctx, record.runId, {
          phase: 'complete', status: result, completedAt: now, error: '', reason: ok ? '' : 'rollback-verified',
          currentRevision: ok ? record.targetRevision : record.previous,
          ...(ok ? { lastSuccessAt: now, autoDisabled: false } : {})
        });
      }
      finalize(ctx, record);
      if (!ok) process.exitCode = 1;
      return true;
    }
  } catch { /* Incomplete or unreadable receipts must remain a durable interlock. */ }
  if (record?.runId && readAutoUpdateState(ctx.dataDir).status !== 'recovery-required') {
    patchOwn(ctx, record.runId, {
      status: 'recovery-required', phase: 'recovery', completedAt: Date.now(),
      reason: 'unverified-deployment', error: 'Deployment requires manual verification'
    });
  }
  console.error('[auto-update] Deployment requires manual verification');
  process.exitCode = 1;
  return true;
}
